package io.github.iamjay.commentary

/** Whether an entry's source is where the commentary says, as FORMAT.md defines it. */
enum class Status(val id: String) { OK("ok"), MOVED("moved"), STALE("stale"), MISSING("missing") }

data class Placement(val lines: Lines, val status: Status)

/** Finds [entry] in [source], the current lines of its file, or null when there is no file. */
fun place(entry: Entry, source: List<CharSequence>?): Placement {
   val said = entry.lines
   if (source == null) return Placement(said, Status.MISSING)

   val anchor = entry.anchor
      ?: return Placement(said, if (said.last <= source.size) Status.OK else Status.STALE)

   fun matches(at: Lines) = at.first >= 1 && at.last <= source.size
      && source[at.first - 1].trim().contentEquals(anchor.first)
      && source[at.last - 1].trim().contentEquals(anchor.last)

   if (matches(said)) return Placement(said, Status.OK)
   for (distance in 1..maxOf(source.size, said.last)) {
      for (by in intArrayOf(-distance, distance)) {
         val at = said.shifted(by)
         if (matches(at)) return Placement(at, Status.MOVED)
      }
   }
   return Placement(said, Status.STALE)
}
