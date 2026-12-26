package io.github.iamjay.commentary

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParseException
import com.google.gson.JsonParser
import java.nio.file.Files
import java.nio.file.Path

/** An inclusive range of source lines, counted from 1. */
data class Lines(val first: Int, val last: Int) {
   operator fun contains(line: Int) = line in first..last
   fun shifted(by: Int) = Lines(first + by, last + by)
   val size get() = last - first + 1
}

data class Anchor(val first: String, val last: String)

data class Entry(val id: String, val file: String, val lines: Lines, val anchor: Anchor?)

class CommentaryFormatException(message: String) : Exception(message)

/**
 * A parsed commentary file. Only what the editor needs is modelled; the page draws the
 * prose from [json]. The format is described in FORMAT.md.
 */
class Commentary private constructor(
   val path: Path,
   val json: JsonObject,
   val title: String,
   val files: Map<String, String>,
   val chapters: Map<String, String>,
   val entries: List<Entry>
) {
   private val byId = entries.associateBy { it.id }

   fun entry(id: String?): Entry? = byId[id]

   /** The repository the paths are relative to, or null when the file is not in one. */
   val repository: Path? = generateSequence(path.parent) { it.parent }.firstOrNull { Files.exists(it.resolve(".git")) }

   companion object {
      private const val FORMAT = "commentary/1"

      fun read(path: Path): Commentary = parse(path, Files.readString(path))

      fun parse(path: Path, text: String): Commentary = try {
         val json = JsonParser.parseString(text).asJsonObject
         val format = json.get("format")?.asString
         if (format != FORMAT) throw CommentaryFormatException("The format is \"$format\", and this plugin reads \"$FORMAT\".")

         val files = json.getAsJsonObject("files").entrySet().associate { (key, value) -> key to value.asString }
         val chapters = json.getAsJsonArray("parts").flatMap { it.asJsonObject.getAsJsonArray("chapters") }.map { it.asJsonObject }
         val entries = chapters.flatMap { it.getAsJsonArray("blocks") }.map { it.asJsonObject }
            .filter { it.get("type")?.asString == "entry" }
            .map { entry(it, files) }

         val ids = entries.map { it.id } + chapters.map { it.get("id").asString }
         ids.groupingBy { it }.eachCount().filterValues { it > 1 }.keys.firstOrNull()?.let {
            throw CommentaryFormatException("The id \"$it\" is used more than once.")
         }
         Commentary(path, json, json.get("title").asString, files,
            chapters.associate { it.get("id").asString to it.get("title").asString }, entries)
      }
      catch (e: CommentaryFormatException) {
         throw e
      }
      catch (e: JsonParseException) {
         throw CommentaryFormatException("It is not valid JSON: ${e.cause?.message ?: e.message}")
      }
      catch (e: RuntimeException) {   // a missing or mistyped field, which Gson reports in several ways
         throw CommentaryFormatException("A required field is missing or has the wrong type. Run `commentary check` on it.")
      }

      private fun entry(json: JsonObject, files: Map<String, String>): Entry {
         val id = json.get("id").asString
         val file = json.get("file").asString
         if (file !in files) throw CommentaryFormatException("Entry \"$id\" is about \"$file\", which is not in files.")
         return Entry(id, file, lines(json.get("lines")) ?: throw CommentaryFormatException("Entry \"$id\" has bad lines."),
            json.getAsJsonObject("anchor")?.let { Anchor(it.get("first").asString, it.get("last").asString) })
      }

      /** Reads `[first, last]`, or null when it is not a proper range. */
      fun lines(json: JsonElement?): Lines? = json?.takeIf { it.isJsonArray }?.asJsonArray
         ?.takeIf { it.size() == 2 }
         ?.let { Lines(it[0].asInt, it[1].asInt) }
         ?.takeIf { it.first in 1..it.last }
   }
}
