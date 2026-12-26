package io.github.iamjay.commentary

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Path

class CommentaryTest {
   private val source = "a {\n  one\n}\n\nb {\n  two\n}\n\na {\n  one\n}".split("\n")

   private fun entry(first: Int, last: Int, anchor: Anchor? = Anchor("b {", "}")) = Entry("e", "F", Lines(first, last), anchor)

   @Test
   fun `an entry whose anchor matches is ok`() =
      assertEquals(Placement(Lines(5, 7), Status.OK), place(entry(5, 7), source))

   @Test
   fun `an entry is found after lines were added or removed above it`() {
      assertEquals(Placement(Lines(5, 7), Status.MOVED), place(entry(2, 4), source))
      assertEquals(Placement(Lines(5, 7), Status.MOVED), place(entry(40, 42), source))
   }

   @Test
   fun `the nearest of several matches wins`() {
      val twice = Anchor("a {", "}")
      assertEquals(Lines(9, 11), place(entry(8, 10, twice), source).lines)
      assertEquals(Lines(1, 3), place(entry(2, 4, twice), source).lines)
   }

   @Test
   fun `an entry whose source changed keeps its lines and is stale`() {
      assertEquals(Placement(Lines(5, 7), Status.STALE), place(entry(5, 7, Anchor("gone", "}")), source))
      // Both ends exist, but a line was added between them.
      assertEquals(Status.STALE, place(entry(5, 8), source).status)
   }

   @Test
   fun `without a file or an anchor`() {
      assertEquals(Status.MISSING, place(entry(5, 7), null).status)
      assertEquals(Status.OK, place(entry(5, 7, null), source).status)
      assertEquals(Status.STALE, place(entry(5, 70, null), source).status)
   }

   private fun parse(blocks: String, format: String = "commentary/1") = Commentary.parse(Path.of("/x/y.json"),
      """{"format":"$format","title":"T","files":{"F":"f.kt"},"parts":[{"chapters":[{"id":"c","title":"C","blocks":[$blocks]}]}]}""")

   @Test
   fun `reads entries and ignores blocks it does not know`() {
      val read = parse("""{"type":"hologram"},{"type":"entry","id":"e","file":"F","lines":[2,3],"markdown":"m"}""")
      assertEquals(listOf(Entry("e", "F", Lines(2, 3), null)), read.entries)
      assertEquals(mapOf("c" to "C"), read.chapters)
   }

   @Test
   fun `refuses what it cannot show, and says why`() {
      fun refusal(blocks: String, format: String = "commentary/1") =
         assertThrows(CommentaryFormatException::class.java) { parse(blocks, format) }.message!!
      assertTrue("commentary/2" in refusal("", "commentary/2"))
      assertTrue("not in files" in refusal("""{"type":"entry","id":"e","file":"G","lines":[2,3]}"""))
      assertTrue("bad lines" in refusal("""{"type":"entry","id":"e","file":"F","lines":[3,2]}"""))
      assertTrue("more than once" in refusal("""{"type":"entry","id":"c","file":"F","lines":[2,3]}"""))
      assertTrue("missing" in refusal("""{"type":"entry","file":"F"}"""))
      assertTrue("not valid JSON" in refusal("{"))
   }
}
