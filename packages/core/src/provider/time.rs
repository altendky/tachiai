//! Provider timestamps.

/// The last millisecond of 9999-12-31 UTC.
pub(crate) const MAX_EPOCH_MS: i64 = 253_402_300_799_999;

fn digits(text: &[u8]) -> Option<i64> {
    if text.is_empty() || !text.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(
        text.iter()
            .fold(0, |value, digit| value * 10 + i64::from(digit - b'0')),
    )
}

/// Days from 1970-01-01 to a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let of_year = (153 * month_index + 2) / 5 + day - 1;
    let of_era_days = of_era * 365 + of_era / 4 - of_era / 100 + of_year;
    era * 146_097 + of_era_days - 719_468
}

fn month_days(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// An RFC 3339 date-time with seconds and an offset
/// (`2026-10-10T00:00:01Z`, `…01.5+09:00`): four-digit year, a real
/// calendar date and time, seconds `00..=59`, one to nine fraction digits
/// (truncated to milliseconds), `Z` or an offset of at most 18 hours, and an
/// instant within `0..=MAX_EPOCH_MS`. Android's schedule rule.
pub(crate) fn rfc3339_epoch_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year = digits(&bytes[0..4])?;
    let month = digits(&bytes[5..7])?;
    let day = digits(&bytes[8..10])?;
    let hour = digits(&bytes[11..13])?;
    let minute = digits(&bytes[14..16])?;
    let second = digits(&bytes[17..19])?;
    let mut rest = &bytes[19..];
    let mut millis = 0;
    if let Some(fraction) = rest.strip_prefix(b".") {
        let count = fraction
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if !(1..=9).contains(&count) {
            return None;
        }
        let mut padded = [b'0'; 3];
        for (slot, digit) in padded.iter_mut().zip(&fraction[..count]) {
            *slot = *digit;
        }
        millis = digits(&padded)?;
        rest = &fraction[count..];
    }
    let offset_minutes = match rest {
        b"Z" => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let hours = digits(&[*h1, *h2])?;
            let minutes = digits(&[*m1, *m2])?;
            if minutes > 59 || hours * 60 + minutes > 18 * 60 {
                return None;
            }
            let total = hours * 60 + minutes;
            if *sign == b'-' { -total } else { total }
        }
        _ => return None,
    };
    if !(1..=12).contains(&month) || day < 1 || day > month_days(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let seconds = days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second
        - offset_minutes * 60;
    let epoch_ms = seconds * 1000 + millis;
    (0..=MAX_EPOCH_MS).contains(&epoch_ms).then_some(epoch_ms)
}

/// A millisecond instant of years 1970 to 9999 as RFC 3339 in UTC, always
/// with milliseconds: `2026-12-14T03:00:00.000Z`.
pub(crate) fn epoch_ms_rfc3339(epoch_ms: i64) -> String {
    let epoch_ms = epoch_ms.clamp(0, MAX_EPOCH_MS);
    let days = epoch_ms.div_euclid(86_400_000);
    let of_day = epoch_ms.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days, the inverse of days_from_civil.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let of_era = z.rem_euclid(146_097);
    let year_of_era = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * of_year + 2) / 153;
    let day = of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let seconds = of_day / 1000;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60,
        of_day % 1000
    )
}

/// An instant as Java 17's `Instant.parse` (`DateTimeFormatter.ISO_INSTANT`)
/// reads it: `uuuu-MM-ddTHH:mm:ss` with a four-digit year and a real
/// calendar date, an optional `.` and up to nine fraction digits (truncated
/// to milliseconds), then `Z` or `±HH:MM` with optional `:ss`, at most 18
/// hours. `24:00:00` without a fraction is the next midnight, and the leap
/// second `23:59:60` reads as `23:59:59`. The instant must be within
/// `0..=MAX_EPOCH_MS`. Android's Continue watching rule.
pub(crate) fn iso_instant_epoch_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year = digits(&bytes[0..4])?;
    let month = digits(&bytes[5..7])?;
    let day = digits(&bytes[8..10])?;
    let mut hour = digits(&bytes[11..13])?;
    let minute = digits(&bytes[14..16])?;
    let mut second = digits(&bytes[17..19])?;
    let mut rest = &bytes[19..];
    let mut nanos_zero = true;
    let mut millis = 0;
    if let Some(fraction) = rest.strip_prefix(b".") {
        let count = fraction
            .iter()
            .take(9)
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        nanos_zero = fraction[..count].iter().all(|digit| *digit == b'0');
        let mut padded = [b'0'; 3];
        for (slot, digit) in padded.iter_mut().zip(&fraction[..count]) {
            *slot = *digit;
        }
        millis = digits(&padded)?;
        rest = &fraction[count..];
    }
    let offset_seconds = match rest {
        b"Z" => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2, tail @ ..] => {
            let hours = digits(&[*h1, *h2])?;
            let minutes = digits(&[*m1, *m2])?;
            let seconds = match tail {
                [] => 0,
                [b':', s1, s2] => digits(&[*s1, *s2])?,
                _ => return None,
            };
            let total = hours * 3_600 + minutes * 60 + seconds;
            if hours > 18 || minutes > 59 || seconds > 59 || total > 18 * 3_600 {
                return None;
            }
            if *sign == b'-' { -total } else { total }
        }
        _ => return None,
    };
    let mut next_day = 0;
    if hour == 24 && minute == 0 && second == 0 && nanos_zero {
        hour = 0;
        next_day = 1;
    } else if hour == 23 && minute == 59 && second == 60 {
        second = 59;
    }
    if !(1..=12).contains(&month) || day < 1 || day > month_days(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let seconds = (days_from_civil(year, month, day) + next_day) * 86_400
        + hour * 3_600
        + minute * 60
        + second
        - offset_seconds;
    let epoch_ms = seconds * 1000 + millis;
    (0..=MAX_EPOCH_MS).contains(&epoch_ms).then_some(epoch_ms)
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/// An HTTP date as Java's `DateTimeFormatter.RFC_1123_DATE_TIME` reads it
/// (`Tue, 3 Jun 2008 11:05:30 GMT`), case-insensitively: an optional weekday
/// that must match the date, a one- or two-digit day, an English month, a
/// four-digit year, `HH:mm` with optional `:ss`, and `GMT` or `±HHMM` of at
/// most 18 hours. As Java's smart resolution does, a day past the month's
/// end (up to 31) becomes its last day and `24:00` (or `24:00:00`) is the
/// next midnight. Java's lenient widths (a two-digit year, a one-digit hour,
/// a two-digit offset) are not read.
pub(crate) fn rfc1123_epoch_ms(text: &str) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    let mut rest = lower.as_str();
    let mut weekday = None;
    if let Some(index) = WEEKDAYS.iter().position(|name| rest.starts_with(name))
        && let Some(after) = rest[3..].strip_prefix(", ")
    {
        weekday = Some(index as i64);
        rest = after;
    }
    let (day, after) = number(rest, 1, 2)?;
    let after = after.strip_prefix(' ')?;
    let month = MONTHS.iter().position(|name| after.starts_with(name))? as i64 + 1;
    let after = after[3..].strip_prefix(' ')?;
    let (year, after) = number(after, 4, 4)?;
    let after = after.strip_prefix(' ')?;
    let (hour, after) = number(after, 2, 2)?;
    let after = after.strip_prefix(':')?;
    let (minute, mut after) = number(after, 2, 2)?;
    let mut second = 0;
    if let Some(seconds) = after.strip_prefix(':') {
        let (value, remaining) = number(seconds, 2, 2)?;
        second = value;
        after = remaining;
    }
    let offset = after.strip_prefix(' ')?;
    let offset_minutes = if offset == "gmt" {
        0
    } else {
        let bytes = offset.as_bytes();
        if !offset.is_ascii() || bytes.len() != 5 || !matches!(bytes[0], b'+' | b'-') {
            return None;
        }
        let (hours, minutes) = (
            number(&offset[1..3], 2, 2)?.0,
            number(&offset[3..5], 2, 2)?.0,
        );
        if minutes > 59 || hours * 60 + minutes > 18 * 60 {
            return None;
        }
        if bytes[0] == b'-' {
            -(hours * 60 + minutes)
        } else {
            hours * 60 + minutes
        }
    };
    if !(1..=31).contains(&day) || minute > 59 || second > 59 {
        return None;
    }
    let day = day.min(month_days(year, month));
    let next_day = match hour {
        0..=23 => 0,
        24 if minute == 0 && second == 0 => 1,
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    // 1970-01-01 was a Thursday (index 3 from Monday).
    if weekday.is_some_and(|weekday| weekday != (days + 3).rem_euclid(7)) {
        return None;
    }
    let seconds = (days + next_day) * 86_400 + (hour % 24) * 3_600 + minute * 60 + second
        - offset_minutes * 60;
    seconds.checked_mul(1000)
}

/// `min..=max` ASCII digits and the rest.
fn number(text: &str, min: usize, max: usize) -> Option<(i64, &str)> {
    let count = text
        .bytes()
        .take(max)
        .take_while(u8::is_ascii_digit)
        .count();
    if count < min {
        return None;
    }
    Some((text[..count].parse().ok()?, &text[count..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_and_offsets() {
        assert_eq!(rfc3339_epoch_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            rfc3339_epoch_ms("2026-10-10T00:00:00Z"),
            Some(1_791_590_400_000)
        );
        assert_eq!(
            rfc3339_epoch_ms("2026-10-10T09:00:00.1239+09:00"),
            Some(1_791_590_400_123)
        );
        assert_eq!(
            rfc3339_epoch_ms("2024-02-29T00:00:00Z"),
            Some(1_709_164_800_000)
        );
        assert_eq!(
            rfc3339_epoch_ms("9999-12-31T23:59:59.999Z"),
            Some(MAX_EPOCH_MS)
        );
        assert_eq!(
            rfc3339_epoch_ms("2026-10-10T00:00:00+18:00"),
            Some(1_791_525_600_000)
        );
        for invalid in [
            "2026-02-29T00:00:00Z",
            "2100-02-29T00:00:00Z",
            "2026-10-10T00:00:00+18:01",
            "2026-10-10T00:00:00+05:60",
            "1969-12-31T23:59:59Z",
            "2026-10-10t00:00:00Z",
            "2026-10-10T00:00:00z",
            "2026-10-10T00:00:00.Z",
            "2026-10-10T00:00:00+0900",
        ] {
            assert_eq!(rfc3339_epoch_ms(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn java_instants() {
        assert_eq!(iso_instant_epoch_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            iso_instant_epoch_ms("2026-10-10T09:00:00.1239+09:00"),
            Some(1_791_590_400_123)
        );
        assert_eq!(
            iso_instant_epoch_ms("2026-10-10T09:00:30+09:00:30"),
            Some(1_791_590_400_000)
        );
        assert_eq!(
            iso_instant_epoch_ms("2026-10-09T24:00:00Z"),
            Some(1_791_590_400_000)
        );
        assert_eq!(
            iso_instant_epoch_ms("2026-10-09T23:59:60.5Z"),
            Some(1_791_590_399_500)
        );
        assert_eq!(
            iso_instant_epoch_ms("2026-10-10T00:00:00.Z"),
            Some(1_791_590_400_000)
        );
        assert_eq!(
            iso_instant_epoch_ms("9999-12-31T23:59:59.999999999Z"),
            Some(MAX_EPOCH_MS)
        );
        for invalid in [
            "2026-02-29T00:00:00Z",
            "2026-10-09T24:00:00.1Z",
            "2026-10-09T24:00:01Z",
            "2026-10-09T23:58:60Z",
            "2026-10-10T00:00:00+18:00:01",
            "2026-10-10T00:00:00+09",
            "2026-10-10T00:00:00+0900",
            "2026-10-10T00:00:00.1234567890Z",
            "2026-10-10T00:00:00z",
            "2026-10-10t00:00:00Z",
            "2026-10-10T00:00Z",
            "1969-12-31T23:59:59Z",
        ] {
            assert_eq!(iso_instant_epoch_ms(invalid), None, "{invalid}");
        }
    }
}
