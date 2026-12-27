package net.fstab.tachiai.core

import java.text.DateFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Date
import java.util.Locale
import java.util.TimeZone

// The core writes the English for its own messages once (#991) and leaves
// holes for what follows the device's locale. This fills them natively.

/** Native formatting for a [Text]'s holes. Tests substitute fixed formats. */
interface TextFormats {
    /** A short local time, e.g. "9:30 PM". */
    fun time(epochMs: Long): String
    /** A local time with seconds. */
    fun timeWithSeconds(epochMs: Long): String
    /** A short weekday, e.g. "Sat". */
    fun weekday(epochMs: Long): String
    /** A short month and day without the year, in the locale's order, e.g. "Dec 5". */
    fun date(epochMs: Long): String
    /** A local date and time with seconds in the medium style, e.g. "Dec 5, 2026, 9:30:15 PM". */
    fun dateTime(epochMs: Long): String
    /** Whether both fall on the same local day. */
    fun sameDay(epochMs: Long, nowEpochMs: Long): Boolean
    /** A nonnegative number of tenths with one fraction digit, e.g. "1.3" or "1,3". */
    fun tenths(tenths: Long): String
}

/** The device's zone and locale, or the given ones. */
class LocalTextFormats(private val zone: ZoneId = ZoneId.systemDefault(),
    private val locale: Locale = Locale.getDefault()) : TextFormats {
    private fun at(epochMs: Long) = Instant.ofEpochMilli(epochMs).atZone(zone)
    override fun time(epochMs: Long): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(at(epochMs))
    override fun timeWithSeconds(epochMs: Long): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.MEDIUM).withLocale(locale).format(at(epochMs))
    override fun weekday(epochMs: Long): String = DateTimeFormatter.ofPattern("EEE", locale).format(at(epochMs))
    // The locale's own pattern for the "MMMd" skeleton, e.g. "MMM d" or "d MMM".
    override fun date(epochMs: Long): String = DateTimeFormatter.ofPattern(
        android.text.format.DateFormat.getBestDateTimePattern(locale, "MMMd"), locale).format(at(epochMs))
    // As java.text.DateFormat.getDateTimeInstance(), which Android's screens used.
    override fun dateTime(epochMs: Long): String =
        DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.MEDIUM, locale)
            .apply { timeZone = TimeZone.getTimeZone(zone) }.format(Date(epochMs))
    override fun sameDay(epochMs: Long, nowEpochMs: Long) = at(epochMs).toLocalDate() == at(nowEpochMs).toLocalDate()
    // "%.1f" uses the locale's decimal separator and no grouping.
    override fun tenths(tenths: Long): String = String.format(locale, "%.1f", tenths / 10.0)
}

/** The text with its holes formatted natively. */
fun Text.render(formats: TextFormats = LocalTextFormats()): String = buildString {
    for (part in parts) when (part) {
        is TextPart.Literal -> append(part.text)
        is TextPart.Time -> append(formats.time(part.epochMs))
        is TextPart.TimeWithSeconds -> append(formats.timeWithSeconds(part.epochMs))
        is TextPart.Weekday -> append(formats.weekday(part.epochMs))
        is TextPart.DateTime -> append(formats.dateTime(part.epochMs))
        is TextPart.Tenths -> append(formats.tenths(part.tenths))
        is TextPart.LocalDay ->
            for (day in if (formats.sameDay(part.epochMs, part.nowEpochMs)) part.sameDay else part.otherDay) when (day) {
                is TextDayPart.Literal -> append(day.text)
                is TextDayPart.Time -> append(formats.time(day.epochMs))
                is TextDayPart.Weekday -> append(formats.weekday(day.epochMs))
                is TextDayPart.Date -> append(formats.date(day.epochMs))
            }
    }
}
