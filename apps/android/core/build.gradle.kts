import org.gradle.api.tasks.testing.Test

plugins {
    alias(libs.plugins.android.library)
    `maven-publish`
}

group = "net.fstab.tachiai"
version = "0.1.0"

val repositoryRoot = layout.projectDirectory.dir("../../..")
val generatedCore = repositoryRoot.dir("build/core")
// CI builds the core once per run with the same script and places its output
// in build/core before setting this; every other build runs the script.
val prebuiltCore = providers.environmentVariable("TACHIAI_PREBUILT_CORE").orNull == "true"
val prepareCore = tasks.register<Exec>("prepareCore") {
    group = "build"
    description = "Build the pinned Rust library and generate its Kotlin bindings."
    workingDir(repositoryRoot)
    commandLine("bash", repositoryRoot.file("scripts/build-android-core.sh").asFile.absolutePath)
    // Cargo owns dependency/incremental tracking. Always invoke its checked build,
    // so changed or absent native outputs cannot silently reuse stale bindings.
    enabled = !prebuiltCore
}

android {
    namespace = "net.fstab.tachiai.core"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }
    defaultConfig {
        minSdk = 26
        ndk.abiFilters += setOf("arm64-v8a", "x86_64")
    }
    lint {
        lintConfig = file("lint.xml")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    // The vector runner, shared with :app's text checks.
    sourceSets.getByName("test").kotlin.directories += "src/conformance/kotlin"
    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

androidComponents {
    onVariants { variant ->
        variant.sources.kotlin?.addStaticSourceDirectory(generatedCore.dir("bindings/kotlin").asFile.absolutePath)
        variant.sources.jniLibs?.addStaticSourceDirectory(generatedCore.dir("native/android").asFile.absolutePath)
        variant.sources.assets?.addStaticSourceDirectory(generatedCore.dir("licenses").asFile.absolutePath)
    }
}

dependencies {
    api("${libs.jna.get()}@aar")
    testImplementation(libs.jna)
    testImplementation(libs.junit)
    testImplementation(libs.json)
    // The conformance runner maps vector JSON onto the generated types.
    testImplementation(libs.kotlin.reflect)
}

tasks.configureEach {
    if (name == "preBuild" || name == "sourceReleaseJar") dependsOn(prepareCore)
}

tasks.withType<Test>().configureEach {
    dependsOn(prepareCore)
    systemProperty("jna.library.path", generatedCore.dir("native/host").asFile.absolutePath)
    systemProperty("tachiai.core.exports", generatedCore.file("exports.json").asFile.absolutePath)
    systemProperty("tachiai.conformance", repositoryRoot.dir("conformance").asFile.absolutePath)
    // Rerun when the vectors, export listing or native library change.
    inputs.dir(repositoryRoot.dir("conformance")).withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.file(generatedCore.file("exports.json")).withPathSensitivity(PathSensitivity.NONE)
    inputs.dir(generatedCore.dir("native/host")).withPathSensitivity(PathSensitivity.RELATIVE)
}

afterEvaluate {
    publishing {
        publications {
            register<MavenPublication>("release") {
                artifactId = "tachiai-core"
                from(components["release"])
            }
        }
    }
}
