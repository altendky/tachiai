import java.security.KeyStore
import java.security.MessageDigest
import com.android.build.api.variant.HostTestBuilder
import com.android.build.api.artifact.SingleArtifact
import javax.inject.Inject
import org.gradle.api.DefaultTask
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.gradle.process.ExecOperations
import org.gradle.api.tasks.testing.Test

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

val localInspection = providers.gradleProperty("tachiaiLocalInspection").orNull.let {
    require(it == null || it == "true" || it == "false") { "tachiaiLocalInspection must be true or false" }
    it == "true"
}
val runningInCi = listOf("CI", "GITHUB_ACTIONS").any {
    providers.environmentVariable(it).orNull?.lowercase() !in listOf(null, "", "false", "0")
}
check(!localInspection || !runningInCi) { "Inspection builds are local-only and cannot be enabled in CI" }

abstract class VerifyDebugKeystore : DefaultTask() {
    @get:InputFile
    abstract val keystoreFile: RegularFileProperty

    @get:Input
    abstract val expectedSha256: Property<String>

    @TaskAction
    fun verify() {
        val file = keystoreFile.get().asFile
        check(file.isFile) { "The shared Android debug keystore is missing at ${file.path}." }
        val keystore = KeyStore.getInstance("PKCS12")
        file.inputStream().use { input ->
            keystore.load(input, "android".toCharArray())
        }
        val certificate = checkNotNull(keystore.getCertificate("androiddebugkey")) {
            "The shared Android debug certificate alias is missing."
        }
        val actual = MessageDigest.getInstance("SHA-256")
            .digest(certificate.encoded)
            .joinToString("") { byte -> "%02X".format(byte) }
        check(actual == expectedSha256.get()) {
            "The Android debug certificate fingerprint does not match the documented identity."
        }
    }
}

abstract class VerifyReleaseIsolation @Inject constructor(private val execOperations: ExecOperations) : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val manifestFile: RegularFileProperty

    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val assetsDirectory: DirectoryProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val checker: RegularFileProperty

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val prototypeManifests: ConfigurableFileCollection

    @get:Input
    abstract val applicationId: Property<String>

    @TaskAction
    fun verify() {
        val arguments = listOf("uv", "run", checker.get().asFile.absolutePath,
            "--manifest", manifestFile.get().asFile.absolutePath,
            "--assets", assetsDirectory.get().asFile.absolutePath,
            "--application-id", applicationId.get()) + prototypeManifests.files.sortedBy { it.path }.flatMap {
                listOf("--forbidden-manifest", it.absolutePath)
            }
        execOperations.exec { commandLine(arguments) }
    }
}

android {
    namespace = "net.fstab.tachiai"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }

    defaultConfig {
        applicationId = "net.fstab.tachiai"
        minSdk = 26
        targetSdk = 37
        ndk {
            // Match the routing/native core targets; do not package JNA-only
            // 32-bit ABIs without the application's other native libraries.
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
        // CI pre-release builds pass a rising code and a pre-release name;
        // local builds keep code 1, so any published build installs over them.
        val releaseNumber = providers.gradleProperty("tachiai.versionCode")
            .map { value -> value.toInt().also { require(it in 1..2_100_000_000) { "Invalid tachiai.versionCode" } } }
        versionCode = releaseNumber.getOrElse(1)
        // #879: only a build given its code names the prerelease-N source; 0 is none.
        buildConfigField("int", "RELEASE_NUMBER", releaseNumber.getOrElse(0).toString())
        // #879: the commit a numbered build comes from, which its licenses
        // screen links as its corresponding source. A Gradle property, so the
        // configuration cache tracks it.
        val sourceCommit = providers.gradleProperty("tachiai.sourceCommit")
            .map { value -> value.also { require(Regex("[0-9a-f]{40}").matches(it)) { "Invalid tachiai.sourceCommit" } } }
        require(!releaseNumber.isPresent || sourceCommit.isPresent) { "tachiai.versionCode needs tachiai.sourceCommit" }
        buildConfigField("String", "SOURCE_COMMIT", "\"${sourceCommit.getOrElse("")}\"")
        versionName = providers.gradleProperty("tachiai.versionName").getOrElse("0.1.0")
        buildConfigField("boolean", "LOCAL_INSPECTION", "false")
        manifestPlaceholders["localInspectionEnabled"] = "false"
        manifestPlaceholders["localInspectionTestOnly"] = "false"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        create("inspect") {
            initWith(getByName("debug"))
            isDebuggable = true
            signingConfig = signingConfigs.getByName("debug")
            versionNameSuffix = "-inspect"
            buildConfigField("boolean", "LOCAL_INSPECTION", "true")
            manifestPlaceholders["localInspectionEnabled"] = "true"
            manifestPlaceholders["localInspectionTestOnly"] = "true"
            matchingFallbacks += "debug"
        }
        create("diagnostic") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".diagnostic"
            versionNameSuffix = "-diagnostic"
            matchingFallbacks += "debug"
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    // A build type's initWith does not inherit the debug source set.
    sourceSets.getByName("inspect") {
        kotlin.directories += "src/debug/kotlin"
        res.srcDir("src/debug/res")
        assets.srcDir("src/debug/assets")
        jniLibs.srcDir("src/debug/jniLibs")
        manifest.srcFile("src/debug/AndroidManifest.xml")
    }
    sourceSets.getByName("testInspect").kotlin.directories += "src/testDebug/kotlin"
    // :core's vector runner, for the route engine's differential test.
    sourceSets.getByName("test").kotlin.directories += "../core/src/conformance/kotlin"

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

androidComponents {
    beforeVariants(selector().withBuildType("inspect")) { variant ->
        variant.enable = localInspection
        if (localInspection) checkNotNull(variant.hostTests[HostTestBuilder.UNIT_TEST_TYPE]).enable = true
    }
    beforeVariants(selector().withBuildType("diagnostic")) { variant ->
        checkNotNull(variant.hostTests[HostTestBuilder.UNIT_TEST_TYPE]).enable = true
    }
    beforeVariants(selector().withBuildType("release")) { variant ->
        checkNotNull(variant.hostTests[HostTestBuilder.UNIT_TEST_TYPE]).enable = true
    }
    onVariants(selector().withBuildType("release")) { variant ->
        tasks.register<VerifyReleaseIsolation>("verifyReleaseIsolation") {
            group = "verification"
            description = "Check release includes the primary app and excludes developer entry points."
            applicationId.set(variant.applicationId)
            manifestFile.set(variant.artifacts.get(SingleArtifact.MERGED_MANIFEST))
            assetsDirectory.set(variant.artifacts.get(SingleArtifact.ASSETS))
            checker.set(rootProject.layout.projectDirectory.file("../../scripts/verify-release-isolation.py"))
            prototypeManifests.from(layout.projectDirectory.file("src/debug/AndroidManifest.xml"),
                layout.projectDirectory.file("src/diagnostic/AndroidManifest.xml"))
        }
    }
}

listOf("Implementation", "RuntimeOnly", "CompileOnly").forEach { suffix ->
    configurations.named("inspect$suffix") { extendsFrom(configurations.getByName("debug$suffix")) }
}

dependencies {
    implementation(project(":core"))
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.webkit)
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.exoplayer.hls)
    implementation(libs.media3.exoplayer.dash)
    implementation(libs.okhttp)
    implementation(libs.zxing.core)
    // #2041 Send to another device's Scan QR code: CameraX frames, decoded by
    // ZXing on the device, without Google Play services.
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    // #643 on-device provider text translation; bundled language ID, models
    // downloaded only after the user enables translation.
    implementation(libs.mlkit.translate)
    implementation(libs.mlkit.language.id)
    // #664 on-device recognition of text in the video picture; the Japanese
    // model is bundled and runs only while Translate text in video runs.
    implementation(libs.mlkit.text.recognition.japanese)
    // Generated by the pinned routebridge build, never checked into Git/APK assets.
    implementation(files(rootProject.layout.projectDirectory.file("routebridge/build/routebridge.aar")))
    implementation(libs.media3.ui)

    val composeBom = platform(libs.compose.bom)
    implementation(composeBom)
    androidTestImplementation(composeBom)

    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)
    debugImplementation(libs.compose.ui.test.manifest)

    testImplementation(libs.junit)
    // Host JVM tests exercise the generated production bindings, not a Kotlin
    // duplicate. The Android runtime uses :core's JNA AAR and packaged libraries.
    testImplementation(libs.jna)
    testImplementation(libs.json)
    // The shared vector runner maps vector JSON onto the generated core types.
    testImplementation(libs.kotlin.reflect)
    testImplementation(libs.okhttp.tls)
    androidTestImplementation(libs.androidx.test.junit)
    // #573 isolate-host feasibility probe only; not in any app variant.
    // #598: hosts the unchanged ABEMA helper outside the WebView.
    implementation(libs.javascriptengine)
    androidTestImplementation(libs.espresso.core)
    androidTestImplementation(libs.compose.ui.test.junit4)
}

tasks.withType<Test>().configureEach {
    val repositoryRoot = rootProject.layout.projectDirectory.dir("../..")
    systemProperty("jna.library.path", repositoryRoot.dir("build/core/native/host").asFile.absolutePath)
    systemProperty("tachiai.core.exports", repositoryRoot.file("build/core/exports.json").asFile.absolutePath)
    systemProperty("tachiai.conformance", repositoryRoot.dir("conformance").asFile.absolutePath)
    // ModelDifferentialTest runs the shared model's vectors against the legacy Kotlin rules.
    systemProperty("tachiai.conformance.model", repositoryRoot.dir("conformance/model").asFile.absolutePath)
    // Rerun when the vectors or their text change.
    inputs.dir(repositoryRoot.dir("conformance")).withPathSensitivity(PathSensitivity.RELATIVE)
}

val verifySharedDebugKeystore = tasks.register<VerifyDebugKeystore>("verifySharedDebugKeystore") {
    keystoreFile.fileValue(File(System.getProperty("user.home"), ".android/debug.keystore"))
    expectedSha256.set("A258F5F71E7D828F51A3AAF6AA94F97B9DBFBD64E0CE08394A59C120914A7A17")
}

tasks.configureEach {
    if (name in listOf("validateSigningDebug", "validateSigningDiagnostic", "validateSigningInspect")) dependsOn(verifySharedDebugKeystore)
}
