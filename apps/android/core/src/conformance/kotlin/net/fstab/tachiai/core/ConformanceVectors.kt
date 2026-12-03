package net.fstab.tachiai.core

import java.io.File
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
 * enums are objects tagged by `kind`. No per-function code is needed here.
 * `:app`'s tests share this file to check their text tables against the
 * vectors' `text`.
 */
object ConformanceVectors {
    // UniFFI puts the top-level functions of `tachiai_core.kt` in this class.
    private const val FUNCTIONS = "net.fstab.tachiai.core.Tachiai_coreKt"
    private const val PACKAGE = "net.fstab.tachiai.core"

    class Export(val rust: String, val binding: String, val parameters: List<String>)
    class Exports(val functions: List<Export>, val types: List<String>)

    private fun property(name: String): File = File(
        System.getProperty(name) ?: error("System property $name is set by :core's test task"))

    fun exports(): Exports {
        val json = JSONObject(property("tachiai.core.exports").readText())
        val functions = json.getJSONArray("functions").let { array ->
            (0 until array.length()).map { index ->
                val entry = array.getJSONObject(index)
                val parameters = entry.getJSONArray("parameters")
                Export(entry.getString("rust"), entry.getString("binding"),
                    (0 until parameters.length()).map { parameters.getString(it) })
            }
        }
        val types = json.getJSONArray("types").let { array -> (0 until array.length()).map { array.getString(it) } }
        return Exports(functions, types)
    }

    /** The generated Kotlin function for an export, or a description of why it is unreachable. */
    fun function(export: Export): KFunction<*> {
        val matches = Class.forName(FUNCTIONS).methods.filter { it.name == export.binding }
        check(matches.size == 1) { "${export.binding}: expected one generated function, found ${matches.size}" }
        val function = checkNotNull(matches.single().kotlinFunction) { "${export.binding}: no Kotlin metadata" }
        val names = function.parameters.map { it.name }
        check(names == export.parameters) { "${export.binding}: parameters $names, expected ${export.parameters}" }
        return function
    }

    fun type(name: String): KClass<*> = Class.forName("$PACKAGE.$name").kotlin

    /** Every vector suite under `conformance/`, with its file. */
    fun suites(): List<Pair<File, JSONObject>> =
        property("tachiai.conformance").walkTopDown().filter { it.isFile && it.extension == "json" }.sorted()
            .map { it to JSONObject(it.readText()) }.toList()

    /** A canonical JSON value (from org.json) as the generated Kotlin type. */
    fun decode(value: Any?, type: KType): Any? = fromJson(value, type)

    /** Every failing case, as a message; empty when all pass. */
    fun run(): List<String> {
        val functions = exports().functions.associateBy { it.rust }
        val failures = mutableListOf<String>()
        val files = property("tachiai.conformance").walkTopDown().filter { it.isFile && it.extension == "json" }.sorted().toList()
        check(files.isNotEmpty()) { "No conformance vectors found" }
        for (file in files) {
            val suite = JSONObject(file.readText())
            val export = functions[suite.getString("function")]
            if (export == null) {
                failures += "${file.path}: ${suite.getString("function")} is not exported"
                continue
            }
            val function = try { function(export) } catch (error: Exception) {
                failures += "${file.path}: ${error.message}"
                continue
            }
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.path}: ${case.getString("name")}"
                try {
                    val input = case.getJSONObject("input")
                    val unknown = input.fieldNames() - export.parameters.toSet()
                    check(unknown.isEmpty()) { "unknown arguments $unknown" }
                    val arguments = function.parameters.map { fromJson(input.opt(it.name!!), it.type) }
                    val actual = normalize(toJson(function.call(*arguments.toTypedArray())))
                    val expected = normalize(case.opt("expected"))
                    if (actual != expected) failures += "$where: expected $expected, got $actual"
                } catch (error: Exception) {
                    failures += "$where: ${error.cause ?: error}"
                }
            }
        }
        return failures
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
            UInt::class -> integer(value).also { check(it >= 0) }.toUInt()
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

    /** JSON values as plain Kotlin values with every integer as Long, for comparison. */
    private fun normalize(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> value.fieldNames().associateWith { normalize(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { normalize(value.get(it)) }
        is Map<*, *> -> value.entries.associate { (key, item) -> key as String to normalize(item) }
        is List<*> -> value.map(::normalize)
        is Int, is Long, is Short, is Byte -> (value as Number).toLong()
        is java.math.BigInteger -> value.longValueExact()
        is Float -> value.toDouble()
        else -> value
    }

    private fun JSONObject.fieldNames(): Set<String> = keys().asSequence().toSet()
    private fun lowerFirst(name: String) = name.replaceFirstChar { it.lowercaseChar() }
    private fun upperSnake(camel: String) = camel.replace(Regex("([a-z0-9])([A-Z])"), "$1_$2").uppercase()
    private fun lowerCamel(upperSnake: String) = upperSnake.lowercase().split('_')
        .mapIndexed { index, part -> if (index == 0) part else part.replaceFirstChar { it.uppercaseChar() } }.joinToString("")
}
