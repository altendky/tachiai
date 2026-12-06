package net.fstab.tachiai.core

import java.io.File
import java.lang.reflect.InvocationTargetException
import kotlin.reflect.KClass
import kotlin.reflect.KFunction
import kotlin.reflect.KType
import kotlin.reflect.full.memberProperties
import kotlin.reflect.full.primaryConstructor
import kotlin.reflect.jvm.kotlinFunction
import org.json.JSONArray
import org.json.JSONObject

/**
 * Runs the shared conformance vectors (`conformance/`) through the generated
 * Kotlin bindings. Vector JSON is converted to and from the generated types by
 * reflection, following the canonical serde form: records are objects with
 * camelCase fields, fieldless enums are camelCase strings and data-carrying
 * enums (and thrown errors) are objects tagged by `kind`. No per-function code
 * is needed here. `:core`'s text test renders each suite's `text` through it,
 * and `:app`'s tests share this file.
 *
 * Beyond plain values (see `packages/model/tests/conformance/main.rs`): bytes
 * are `{"utf8": …}` or `{"hex": …}`; an opaque argument is the call producing
 * it, `{"$call": …, "input": {…}}`; an opaque result is compared through the
 * suite's `view`; a function that throws has the result `{"ok": value}` or
 * `{"error": value}`. No output, `toString` or exception message may contain a
 * canary secret, except `reveal_*` results and bytes.
 */
object ConformanceVectors {
    private const val CANARY = "CANARY"

    class Export(
        val rust: String, val binding: String, val module: String, val parameters: List<String>,
        val parameterKinds: List<String>, val returns: String, val throws: String?,
    )
    class TypeExport(val name: String, val module: String, val kind: String)
    class Exports(val functions: List<Export>, val types: List<TypeExport>)

    private fun property(name: String): File = File(
        System.getProperty(name) ?: error("System property $name is set by :core's test task"))

    private fun JSONArray.strings() = (0 until length()).map { getString(it) }

    fun exports(): Exports {
        val json = JSONObject(property("tachiai.core.exports").readText())
        val functions = json.getJSONArray("functions").let { array ->
            (0 until array.length()).map { index ->
                val entry = array.getJSONObject(index)
                Export(entry.getString("rust"), entry.getString("binding"), entry.getString("module"),
                    entry.getJSONArray("parameters").strings(), entry.getJSONArray("parameterKinds").strings(),
                    entry.getString("returns"), entry.optString("throws").takeIf { !entry.isNull("throws") })
            }
        }
        val types = json.getJSONArray("types").let { array ->
            (0 until array.length()).map { index ->
                val entry = array.getJSONObject(index)
                TypeExport(entry.getString("name"), entry.getString("module"), entry.getString("kind"))
            }
        }
        return Exports(functions, types)
    }

    // Each crate is its own UniFFI namespace: `tachiai_model` is generated as
    // `net.fstab.tachiai.model`, with its top-level functions in `Tachiai_modelKt`.
    private fun kotlinPackage(module: String) = "net.fstab.tachiai." + module.removePrefix("tachiai_")
    private fun functionsClass(module: String) = kotlinPackage(module) + "." + module.replaceFirstChar { it.uppercaseChar() } + "Kt"
    // UniFFI names an error type `…Error` as the exception `…Exception`.
    private fun kotlinTypeName(type: TypeExport) =
        if (type.kind == "error" && type.name.endsWith("Error")) type.name.removeSuffix("Error") + "Exception" else type.name

    /** The generated Kotlin function for an export, or a description of why it is unreachable. */
    fun function(export: Export): KFunction<*> {
        // A function taking an unsigned (inline class) value has a mangled JVM name.
        val matches = Class.forName(functionsClass(export.module)).methods
            .filter { it.name == export.binding || it.name.startsWith(export.binding + "-") }
        check(matches.size == 1) { "${export.binding}: expected one generated function, found ${matches.size}" }
        val function = checkNotNull(matches.single().kotlinFunction) { "${export.binding}: no Kotlin metadata" }
        val names = function.parameters.map { it.name }
        check(names == export.parameters) { "${export.binding}: parameters $names, expected ${export.parameters}" }
        return function
    }

    fun type(type: TypeExport): KClass<*> = Class.forName(kotlinPackage(type.module) + "." + kotlinTypeName(type)).kotlin

    private class Outcome(val value: Any?, val error: Throwable?)

    private class Runner(exports: Exports) {
        val functions = exports.functions.associateBy { it.rust }
        val errors = exports.types.filter { it.kind == "error" }.associate { it.name to type(it) }
        val handles = mutableListOf<AutoCloseable>()

        fun export(name: String) = functions[name] ?: error("$name is not exported")

        fun call(name: String, input: JSONObject, viewed: Any? = null): Outcome {
            val export = export(name)
            val unknown = input.fieldNames() - export.parameters.toSet()
            check(unknown.isEmpty()) { "unknown arguments $unknown" }
            val function = function(export)
            val arguments = function.parameters.mapIndexed { index, parameter ->
                when (export.parameterKinds[index]) {
                    "bytes" -> bytesFromJson(input.get(parameter.name!!))
                    "opaque" -> viewed ?: opaque(input.get(parameter.name!!))
                    else -> fromJson(input.opt(parameter.name!!), parameter.type)
                }
            }
            val value = try { function.call(*arguments.toTypedArray()) } catch (error: InvocationTargetException) {
                val cause = error.cause ?: error
                val thrown = export.throws?.let { errors[it] }
                if (thrown != null && thrown.isInstance(cause)) return Outcome(null, cause)
                throw cause
            }
            if (value is AutoCloseable) handles += value
            return Outcome(value, null)
        }

        fun opaque(value: Any?): Any {
            check(value is JSONObject && value.fieldNames() == setOf("\$call", "input")) {
                "an opaque argument is written {\"\$call\": …, \"input\": {…}}"
            }
            val outcome = call(value.getString("\$call"), value.getJSONObject("input"))
            check(outcome.error == null) { "its call failed with ${outcome.error}" }
            return checkNotNull(outcome.value)
        }

        fun render(value: Any?, export: Export, view: String?): Any? = when (export.returns) {
            "bytes" -> bytesToJson(value as ByteArray)
            "opaque" -> toJson(call(checkNotNull(view) { "an opaque result needs the suite's `view`" }, JSONObject(), value).value)
            else -> toJson(value)
        }

        fun close() { handles.forEach { it.close() }; handles.clear() }
    }

    /** Every vector suite under `conformance/`, with its file. */
    fun suites(): List<Pair<File, JSONObject>> =
        property("tachiai.conformance").walkTopDown().filter { it.isFile && it.extension == "json" }.sorted()
            .map { it to JSONObject(it.readText()) }.toList()

    /** A canonical JSON value (from org.json) as the generated Kotlin type. */
    fun decode(value: Any?, type: KType): Any? = fromJson(value, type)

    /** Every failing case, as a message; empty when all pass. */
    fun run(): List<String> {
        val exports = exports()
        val failures = mutableListOf<String>()
        val files = property("tachiai.conformance").walkTopDown().filter { it.isFile && it.extension == "json" }.sorted().toList()
        check(files.isNotEmpty()) { "No conformance vectors found" }
        for (file in files) {
            val suite = JSONObject(file.readText())
            val runner = Runner(exports)
            val export = runner.functions[suite.getString("function")]
            if (export == null) {
                failures += "${file.path}: ${suite.getString("function")} is not exported"
                continue
            }
            try { function(export) } catch (error: Exception) {
                failures += "${file.path}: ${error.message}"
                continue
            }
            val view = suite.optString("view").takeIf { suite.has("view") }
            val reveals = export.rust.startsWith("reveal_")
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.path}: ${case.getString("name")}"
                try {
                    val outcome = runner.call(export.rust, case.getJSONObject("input"))
                    val actual = normalize(when {
                        outcome.error != null -> mapOf("error" to toJson(outcome.error))
                        export.throws != null -> mapOf("ok" to runner.render(outcome.value, export, view))
                        else -> runner.render(outcome.value, export, view)
                    })
                    val expected = normalize(case.opt("expected"))
                    if (actual != expected) failures += "$where: expected $expected, got $actual"
                    val text = "$actual ${outcome.error} ${outcome.error?.message} ${outcome.value}"
                    if (!reveals && export.returns != "bytes" && CANARY in text) failures += "$where: a canary secret reached the output"
                } catch (error: Exception) {
                    failures += "$where: $error"
                } finally {
                    runner.close()
                }
            }
        }
        return failures
    }

    private fun bytesFromJson(value: Any?): ByteArray {
        check(value is JSONObject && value.length() == 1) { "bytes are written {\"utf8\": …} or {\"hex\": …}" }
        return when {
            value.has("utf8") -> value.getString("utf8").toByteArray(Charsets.UTF_8)
            value.has("hex") -> value.getString("hex").let { hex ->
                check(hex.length % 2 == 0) { "odd hex length" }
                ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
            }
            else -> error("bytes are written {\"utf8\": …} or {\"hex\": …}")
        }
    }

    private fun bytesToJson(bytes: ByteArray): Map<String, Any?> = try {
        val text = Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
            .decode(java.nio.ByteBuffer.wrap(bytes)).toString()
        mapOf("utf8" to text)
    } catch (_: java.nio.charset.CharacterCodingException) {
        mapOf("hex" to bytes.joinToString("") { "%02x".format(it) })
    }

    private fun fromJson(value: Any?, type: KType): Any? {
        if (value == null || value == JSONObject.NULL) {
            check(type.isMarkedNullable) { "null for non-nullable $type" }
            return null
        }
        val classifier = type.classifier as KClass<*>
        return when (classifier) {
            Long::class -> integer(value)
            Int::class -> Math.toIntExact(integer(value))
            Short::class -> integer(value).toInt().toShort()
            Byte::class -> integer(value).toInt().toByte()
            ULong::class -> integer(value).also { check(it >= 0) }.toULong()
            UInt::class -> integer(value).also { check(it in 0..0xFFFF_FFFFL) }.toUInt()
            UShort::class -> integer(value).also { check(it in 0..0xFFFF) }.toUShort()
            UByte::class -> integer(value).also { check(it in 0..0xFF) }.toUByte()
            Double::class -> (value as Number).toDouble()
            Float::class -> (value as Number).toFloat()
            Boolean::class -> value as Boolean
            String::class -> value as String
            List::class -> (value as JSONArray).let { array ->
                (0 until array.length()).map { fromJson(array.opt(it), type.arguments.single().type!!) }
            }
            else -> fromJsonType(value, classifier)
        }
    }

    private fun integer(value: Any): Long = when (value) {
        is Int, is Long, is Short, is Byte -> (value as Number).toLong()
        is java.math.BigInteger -> value.longValueExact()
        else -> error("$value is not an integer")
    }

    private fun fromJsonType(value: Any, type: KClass<*>): Any? {
        if (type.java.isEnum) {
            val name = upperSnake(value as String)
            return type.java.enumConstants.single { (it as Enum<*>).name == name }
        }
        if (type.isSealed) {
            val fields = value as JSONObject
            val kind = fields.getString("kind")
            val variant = type.sealedSubclasses.singleOrNull { lowerFirst(it.simpleName!!) == kind }
                ?: error("${type.simpleName} has no variant $kind")
            return variant.objectInstance ?: construct(variant, fields, setOf("kind"))
        }
        return construct(type, value as JSONObject, emptySet())
    }

    private fun construct(type: KClass<*>, fields: JSONObject, ignored: Set<String>): Any {
        val constructor = checkNotNull(type.primaryConstructor) { "${type.simpleName} has no constructor" }
        val names = constructor.parameters.map { it.name!! }.toSet()
        val unknown = fields.fieldNames() - names - ignored
        check(unknown.isEmpty()) { "${type.simpleName} has no fields $unknown" }
        return constructor.call(*constructor.parameters.map {
            check(fields.has(it.name!!)) { "${type.simpleName}.${it.name} is missing" }
            fromJson(fields.get(it.name!!), it.type)
        }.toTypedArray())
    }

    private fun toJson(value: Any?): Any? = when (value) {
        null -> null
        is Number, is Boolean, is String -> value
        is ULong -> value.toLong()
        is UInt -> value.toLong()
        is UShort -> value.toLong()
        is UByte -> value.toLong()
        is List<*> -> value.map(::toJson)
        is Enum<*> -> lowerCamel(value.name)
        else -> {
            val type = value::class
            val fields = linkedMapOf<String, Any?>()
            val sealed = type.supertypes.mapNotNull { it.classifier as? KClass<*> }.firstOrNull { it.isSealed }
            if (sealed != null) fields["kind"] = lowerFirst(type.simpleName!!)
            if (type.objectInstance == null) {
                val properties = type.memberProperties.associateBy { it.name }
                for (parameter in checkNotNull(type.primaryConstructor) { "${type.simpleName} has no constructor" }.parameters) {
                    fields[parameter.name!!] = toJson(properties.getValue(parameter.name!!).getter.call(value))
                }
            }
            fields
        }
    }

    /** JSON values as plain Kotlin values with every integer as Long and every fraction as Double, for comparison. */
    private fun normalize(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> value.fieldNames().associateWith { normalize(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { normalize(value.get(it)) }
        is Map<*, *> -> value.entries.associate { (key, item) -> key as String to normalize(item) }
        is List<*> -> value.map(::normalize)
        is Int, is Long, is Short, is Byte -> (value as Number).toLong()
        is java.math.BigInteger -> value.longValueExact()
        is Float -> value.toDouble()
        // The JSON reader keeps decimals exact; the bindings return Double.
        is java.math.BigDecimal -> value.toDouble()
        else -> value
    }

    private fun JSONObject.fieldNames(): Set<String> = keys().asSequence().toSet()
    private fun lowerFirst(name: String) = name.replaceFirstChar { it.lowercaseChar() }
    private fun upperSnake(camel: String) = camel.replace(Regex("([a-z0-9])([A-Z])"), "$1_$2").uppercase()
    private fun lowerCamel(upperSnake: String) = upperSnake.lowercase().split('_')
        .mapIndexed { index, part -> if (index == 0) part else part.replaceFirstChar { it.uppercaseChar() } }.joinToString("")
}
