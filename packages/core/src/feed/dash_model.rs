//! What a DASH manifest's model may hold (#1375), one rule for every
//! platform, from Android's `BoundedDashManifestParser.kt`: its segment
//! timelines, base URLs, periods, representations, `Location` and attribute
//! values (#1487). The limits
//! are [`dash_manifest_limits`](super::dash_manifest_limits) and
//! [`dash_admission_limits`](super::dash_admission_limits).
//!
//! Android applies these rules as Media3 builds its model. A player that
//! builds its own model (the browser's Shaka) applies them to the document
//! before its player reads it: [`dash_segment_timeline`] counts a timeline's
//! entries as Media3 expands them, reading the numbers as Java does.

use super::{dash_admission_limits, dash_manifest_limits};
use crate::export;

/// Media3's `C.TIME_UNSET`.
const TIME_UNSET: i64 = i64::MIN + 1;

/// One more segment timeline element, after `prior` in the same manifest
/// (Android's `buildSegmentTimelineElement`): its duration is positive and
/// the manifest's elements are at most the admission limits' `files`. The
/// count with it, or `None` to refuse the manifest.
#[export]
pub fn dash_timeline_element(prior: i64, duration: i64) -> Option<i64> {
    let count = prior.checked_add(1)?;
    (prior >= 0 && duration > 0 && count <= i64::from(dash_admission_limits().files))
        .then_some(count)
}

/// One `<S>` of a segment timeline, its attributes as written: absent is
/// `None`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashSegmentTimelineEntry {
    pub t: Option<String>,
    pub d: Option<String>,
    pub r: Option<String>,
}

/// One `<SegmentTimeline>` as written, with what it needs from around it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashSegmentTimelineInput {
    /// The manifest's elements before this timeline.
    pub prior: i64,
    pub entries: Vec<DashSegmentTimelineEntry>,
    /// Its period's `duration` as written; absent is `None`.
    pub period_duration: Option<String>,
    /// Its template's or list's `timescale`, its own or inherited as
    /// written; absent is `None` (1).
    pub timescale: Option<String>,
}

/// The manifest's elements after one segment timeline, or `None` to refuse
/// the manifest. The entries expand as Media3's `parseSegmentTimeline`
/// expands them, each element then counted by [`dash_timeline_element`]: an
/// entry's `r` (an `int`) repeats it, and a negative `r` repeats it until
/// the next entry's `t` or, for the last, the period's end (its duration in
/// the timescale). Numbers read as Java's `Long.parseLong` and
/// `Integer.parseInt`, ASCII digits only; the duration as Media3's
/// `parseXsDuration`, without hexadecimal numbers. Anything those refuse
/// refuses the manifest, as Media3's parse fails.
#[export]
pub fn dash_segment_timeline(input: DashSegmentTimelineInput) -> Option<i64> {
    let timescale = match &input.timescale {
        Some(text) => java_long(text)?,
        None => 1,
    };
    let period_ms = match &input.period_duration {
        Some(text) => xs_duration_ms(text)?,
        None => TIME_UNSET,
    };
    let mut count = input.prior;
    let mut elapsed = 0i64;
    let mut previous: Option<(i64, i32)> = None;
    for entry in &input.entries {
        let start = match &entry.t {
            Some(text) => java_long(text)?,
            None => TIME_UNSET,
        };
        if let Some((duration, repeat)) = previous {
            elapsed = expand(&mut count, elapsed, duration, repeat, start)?;
        }
        if start != TIME_UNSET {
            elapsed = start;
        }
        let duration = match &entry.d {
            Some(text) => java_long(text)?,
            None => TIME_UNSET,
        };
        let repeat = match &entry.r {
            Some(text) => java_int(text)?,
            None => 0,
        };
        previous = Some((duration, repeat));
    }
    if let Some((duration, repeat)) = previous {
        let end = scale_large_value(period_ms, timescale, 1000)?;
        expand(&mut count, elapsed, duration, repeat, end)?;
    }
    Some(count)
}

/// Media3's `addSegmentTimelineElementsToList`: the entry's elements from
/// `start`, each counted; the time after them.
fn expand(count: &mut i64, start: i64, duration: i64, repeat: i32, end: i64) -> Option<i64> {
    let elements = if repeat >= 0 {
        1i32.wrapping_add(repeat)
    } else {
        // Util.ceilDivide, then a long-to-int conversion.
        if duration == 0 {
            return None;
        }
        end.wrapping_sub(start)
            .wrapping_add(duration)
            .wrapping_sub(1)
            .wrapping_div(duration) as i32
    };
    let mut time = start;
    for _ in 0..elements.max(0) {
        *count = dash_timeline_element(*count, duration)?;
        time = time.wrapping_add(duration);
    }
    Some(time)
}

/// Java's `Long.parseLong`, ASCII digits only.
pub(crate) fn java_long(text: &str) -> Option<i64> {
    let (negative, digits) = match text.as_bytes().first()? {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let mut value = 0i64;
    for byte in digits.bytes() {
        let digit = i64::from(byte - b'0');
        value = value.checked_mul(10)?;
        value = if negative {
            value.checked_sub(digit)?
        } else {
            value.checked_add(digit)?
        };
    }
    Some(value)
}

/// Java's `Integer.parseInt`, ASCII digits only.
fn java_int(text: &str) -> Option<i32> {
    i32::try_from(java_long(text)?).ok()
}

/// Java's `Double.parseDouble` for decimal numbers: Java's trimming, a sign,
/// `NaN`, `Infinity`, or digits with a point and an exponent and an optional
/// `f` or `d`. Hexadecimal numbers are refused.
fn java_double(text: &str) -> Option<f64> {
    let text = text.trim_matches(|character: char| character <= ' ');
    let (negative, body) = match text.as_bytes().first()? {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    let magnitude = match body {
        "NaN" => f64::NAN,
        "Infinity" => f64::INFINITY,
        _ => {
            let number = body.strip_suffix(['f', 'F', 'd', 'D']).unwrap_or(body);
            let (mantissa, exponent) = match number.find(['e', 'E']) {
                Some(at) => (&number[..at], Some(&number[at + 1..])),
                None => (number, None),
            };
            let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
            let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
            if whole.len() + fraction.len() == 0 || !digits(whole) || !digits(fraction) {
                return None;
            }
            if let Some(exponent) = exponent {
                let unsigned = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
                if unsigned.is_empty() || !digits(unsigned) {
                    return None;
                }
            }
            number.parse::<f64>().ok()?
        }
    };
    Some(if negative { -magnitude } else { magnitude })
}

/// Media3's `Util.parseXsDuration` in milliseconds: an ISO 8601 duration as
/// `^(-)?P((n)Y)?((n)M)?((n)D)?(T((n)H)?((n)M)?((s)S)?)?$` with digits `n`
/// and digits and points `s`, a year 31556908.8 s and a month 2629739 s;
/// anything else a number of hours.
pub(crate) fn xs_duration_ms(text: &str) -> Option<i64> {
    let Some(parts) = xs_duration_parts(text) else {
        return Some((java_double(text)? * 3600.0 * 1000.0) as i64);
    };
    let term = |part: Option<&str>, unit: f64| -> Option<f64> {
        part.map_or(Some(0.0), |value| {
            java_double(value).map(|number| number * unit)
        })
    };
    let mut seconds = term(parts.years, 3.155_690_88e7)?;
    seconds += term(parts.months, 2_629_739.0)?;
    seconds += term(parts.days, 86_400.0)?;
    seconds += term(parts.hours, 3600.0)?;
    seconds += term(parts.minutes, 60.0)?;
    seconds += term(parts.seconds, 1.0)?;
    let ms = (seconds * 1000.0) as i64;
    Some(if parts.negative {
        ms.wrapping_neg()
    } else {
        ms
    })
}

/// An `xs:duration` attribute of a manifest, such as a live manifest's
/// `timeShiftBufferDepth` or a period's `start`, in milliseconds as Media3's
/// `parseXsDuration` reads it ([`xs_duration_ms`]), for a host whose player
/// parses the manifest itself (#974). `None` where Media3's parse throws.
#[export]
pub fn dash_duration_ms(text: String) -> Option<i64> {
    xs_duration_ms(&text)
}

/// The groups of Media3's duration pattern, each present one as written.
struct XsDuration<'a> {
    negative: bool,
    years: Option<&'a str>,
    months: Option<&'a str>,
    days: Option<&'a str>,
    hours: Option<&'a str>,
    minutes: Option<&'a str>,
    seconds: Option<&'a str>,
}

fn xs_duration_parts(text: &str) -> Option<XsDuration<'_>> {
    let (negative, rest) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let mut rest = rest.strip_prefix('P')?;
    let digit = |byte: u8| byte.is_ascii_digit();
    let years = xs_group(&mut rest, 'Y', digit);
    let months = xs_group(&mut rest, 'M', digit);
    let days = xs_group(&mut rest, 'D', digit);
    let (mut hours, mut minutes, mut seconds) = (None, None, None);
    if let Some(time) = rest.strip_prefix('T') {
        rest = time;
        hours = xs_group(&mut rest, 'H', digit);
        minutes = xs_group(&mut rest, 'M', digit);
        seconds = xs_group(&mut rest, 'S', |byte| byte.is_ascii_digit() || byte == b'.');
    }
    rest.is_empty().then_some(XsDuration {
        negative,
        years,
        months,
        days,
        hours,
        minutes,
        seconds,
    })
}

/// One optional group of the duration pattern: the allowed characters, then
/// `unit`. Where the unit does not follow, the pattern leaves the group out.
fn xs_group<'a>(rest: &mut &'a str, unit: char, allowed: fn(u8) -> bool) -> Option<&'a str> {
    let text: &'a str = rest;
    let length = text.bytes().take_while(|byte| allowed(*byte)).count();
    if !text[length..].starts_with(unit) {
        return None;
    }
    *rest = &text[length + 1..];
    Some(&text[..length])
}

/// Media3's `Util.scaleLargeValue` rounding down: `value * multiplier /
/// divisor`, `None` where it throws.
fn scale_large_value(value: i64, multiplier: i64, divisor: i64) -> Option<i64> {
    if value == 0 || multiplier == 0 {
        return Some(0);
    }
    if divisor >= multiplier && divisor.wrapping_rem(multiplier) == 0 {
        return divide(value, divisor.wrapping_div(multiplier));
    }
    if divisor < multiplier && multiplier.wrapping_rem(divisor) == 0 {
        return Some(value.saturating_mul(multiplier.wrapping_div(divisor)));
    }
    if divisor >= value && divisor.wrapping_rem(value) == 0 {
        return divide(multiplier, divisor.wrapping_div(value));
    }
    if divisor < value && value.wrapping_rem(divisor) == 0 {
        return Some(multiplier.saturating_mul(value.wrapping_div(divisor)));
    }
    let numerator = value.saturating_mul(multiplier);
    if numerator != i64::MAX && numerator != i64::MIN {
        return divide(numerator, divisor);
    }
    let common = gcd(multiplier.wrapping_abs(), divisor.wrapping_abs())?;
    let multiplier = multiplier.wrapping_div(common);
    let divisor = divisor.wrapping_div(common);
    let common = gcd(value.wrapping_abs(), divisor.wrapping_abs())?;
    let value = value.wrapping_div(common);
    let divisor = divisor.wrapping_div(common);
    let numerator = value.saturating_mul(multiplier);
    if numerator != i64::MAX && numerator != i64::MIN {
        return divide(numerator, divisor);
    }
    let result = value as f64 * (multiplier as f64 / divisor as f64);
    if result > i64::MAX as f64 {
        Some(i64::MAX)
    } else if result < i64::MIN as f64 {
        Some(i64::MIN)
    } else if result.is_finite() && result < i64::MAX as f64 {
        Some(result as i64)
    } else {
        None
    }
}

/// Guava's `LongMath.divide` rounding down.
fn divide(numerator: i64, divisor: i64) -> Option<i64> {
    (divisor != 0).then(|| numerator.wrapping_div(divisor))
}

/// Guava's `LongMath.gcd`, which refuses a negative operand.
fn gcd(mut a: i64, mut b: i64) -> Option<i64> {
    if a < 0 || b < 0 {
        return None;
    }
    while b != 0 {
        (a, b) = (b, a % b);
    }
    Some(a)
}

/// One more `<BaseURL>`, after `prior` in the same manifest (Android's
/// `parseBaseUrl`): the manifest's elements are at most `base_url_elements`,
/// and the base URLs it is resolved against (`inherited`, the enclosing
/// level's) and the ones it resolves to (`resolved`: one when absolute, else
/// one for each inherited) at most `base_urls`. The count with it, or `None`
/// to refuse the manifest.
#[export]
pub fn dash_base_url_element(prior: i64, inherited: i64, resolved: i64) -> Option<i64> {
    let limits = dash_manifest_limits();
    let count = prior.checked_add(1)?;
    let most = i64::from(limits.base_urls);
    (prior >= 0
        && count <= i64::from(limits.base_url_elements)
        && (0..=most).contains(&inherited)
        && (0..=most).contains(&resolved))
    .then_some(count)
}

/// Whether a manifest may hold `periods` periods and `representations`
/// representations (Android's model counts): 1 to `periods`, and at most
/// `representations`.
#[export]
pub fn dash_manifest_shape_allowed(periods: i64, representations: i64) -> bool {
    let limits = dash_manifest_limits();
    (1..=i64::from(limits.periods)).contains(&periods)
        && (0..=i64::from(limits.representations)).contains(&representations)
}

/// Whether one representation, or one segment it serves, may have `count`
/// base URLs: 1 to `base_urls`.
#[export]
pub fn dash_representation_base_urls_allowed(count: i64) -> bool {
    (1..=i64::from(dash_manifest_limits().base_urls)).contains(&count)
}

/// Whether a manifest may hold one attribute (#1487), its name as written
/// and its value as XML decodes it: every player must be able to read it
/// alike. A value holding both `"` and `'` is refused, as is a `media`,
/// `initialization` or `sourceURL` value still holding a character reference
/// after decoding (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`,
/// `&lrm;`, `&rlm;`, or `&#` and hexadecimal digits, optionally after `x`),
/// which a player decoding those URLs again would read as another URL. The
/// browser's player reads attribute values from text it is given, which can
/// quote a value with only one of the two quotes, and decodes those three
/// attributes once more.
#[export]
pub fn dash_attribute_allowed(name: String, value: String) -> bool {
    !(value.contains('"') && value.contains('\'')
        || matches!(name.as_str(), "media" | "initialization" | "sourceURL")
            && holds_character_reference(&value))
}

/// Whether `text` holds a reference the browser's player decodes in a URL
/// attribute (Shaka's `StringUtils.htmlUnescape`).
fn holds_character_reference(text: &str) -> bool {
    const NAMES: [&str; 8] = ["amp", "lt", "gt", "quot", "apos", "nbsp", "lrm", "rlm"];
    let hex =
        |digits: &str| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_hexdigit());
    text.match_indices('&').any(|(at, _)| {
        let rest = &text[at + 1..];
        rest.find(';').is_some_and(|end| {
            let body = &rest[..end];
            NAMES.contains(&body)
                || body.strip_prefix('#').is_some_and(|number| {
                    hex(number) || number.strip_prefix(['x', 'X']).is_some_and(hex)
                })
        })
    })
}

/// Whether a manifest's `Location` names the manifest itself (Android's
/// model check): the text as written, resolved against the manifest's URL
/// as RFC 3986 resolves a reference, then equal to it as Java's `URI`
/// compares (the scheme and host in any case, escapes' hex digits in any
/// case). A text Java's `URI` would refuse, such as one with a space, is
/// refused.
#[export]
pub fn dash_location_allowed(manifest: String, location: String) -> bool {
    let (Some(base), Some(reference)) = (UriParts::of(&manifest), UriParts::of(&location)) else {
        return false;
    };
    if base.scheme.is_none() || !java_uri_text(&manifest) {
        return false;
    }
    let resolved = base.resolve(&reference).text();
    java_uri_text(&resolved) && java_uri_key(&resolved) == java_uri_key(&manifest)
}

/// `reference` resolved against the address `base` as RFC 3986 resolves one,
/// with nothing checked; none when `base` has no scheme.
pub(crate) fn resolve_reference(base: &str, reference: &str) -> Option<String> {
    let (base, reference) = (UriParts::of(base)?, UriParts::of(reference)?);
    base.scheme?;
    Some(base.resolve(&reference).text())
}

/// RFC 3986's five components, as written.
struct UriParts<'a> {
    scheme: Option<&'a str>,
    authority: Option<&'a str>,
    path: String,
    query: Option<&'a str>,
    fragment: Option<&'a str>,
}

impl<'a> UriParts<'a> {
    /// RFC 3986 appendix B.
    fn of(text: &'a str) -> Option<Self> {
        let (rest, fragment) = match text.split_once('#') {
            Some((rest, fragment)) => (rest, Some(fragment)),
            None => (text, None),
        };
        let (rest, query) = match rest.split_once('?') {
            Some((rest, query)) => (rest, Some(query)),
            None => (rest, None),
        };
        let (scheme, rest) = match rest.find(':') {
            Some(at) if at > 0 && !rest[..at].contains('/') => (Some(&rest[..at]), &rest[at + 1..]),
            _ => (None, rest),
        };
        let (authority, path) = match rest.strip_prefix("//") {
            Some(after) => {
                let end = after.find('/').unwrap_or(after.len());
                (Some(&after[..end]), &after[end..])
            }
            None => (None, rest),
        };
        Some(Self {
            scheme,
            authority,
            path: path.to_owned(),
            query,
            fragment,
        })
    }

    /// RFC 3986 section 5.2.2, strictly.
    fn resolve(&self, reference: &UriParts<'a>) -> UriParts<'a> {
        if reference.scheme.is_some() {
            return UriParts {
                scheme: reference.scheme,
                authority: reference.authority,
                path: remove_dot_segments(&reference.path),
                query: reference.query,
                fragment: reference.fragment,
            };
        }
        if reference.authority.is_some() {
            return UriParts {
                scheme: self.scheme,
                authority: reference.authority,
                path: remove_dot_segments(&reference.path),
                query: reference.query,
                fragment: reference.fragment,
            };
        }
        let (path, query) = if reference.path.is_empty() {
            (self.path.clone(), reference.query.or(self.query))
        } else if reference.path.starts_with('/') {
            (remove_dot_segments(&reference.path), reference.query)
        } else {
            let merged = if self.authority.is_some() && self.path.is_empty() {
                format!("/{}", reference.path)
            } else {
                let directory = self.path.rfind('/').map_or("", |at| &self.path[..=at]);
                format!("{directory}{}", reference.path)
            };
            (remove_dot_segments(&merged), reference.query)
        };
        UriParts {
            scheme: self.scheme,
            authority: self.authority,
            path,
            query,
            fragment: reference.fragment,
        }
    }

    /// RFC 3986 section 5.3.
    fn text(&self) -> String {
        let mut text = String::new();
        if let Some(scheme) = self.scheme {
            text.push_str(scheme);
            text.push(':');
        }
        if let Some(authority) = self.authority {
            text.push_str("//");
            text.push_str(authority);
        }
        text.push_str(&self.path);
        if let Some(query) = self.query {
            text.push('?');
            text.push_str(query);
        }
        if let Some(fragment) = self.fragment {
            text.push('#');
            text.push_str(fragment);
        }
        text
    }
}

/// RFC 3986 section 5.2.4.
fn remove_dot_segments(path: &str) -> String {
    let mut input = path;
    let mut output: Vec<&str> = Vec::new();
    while !input.is_empty() {
        if let Some(rest) = input
            .strip_prefix("../")
            .or_else(|| input.strip_prefix("./"))
        {
            input = rest;
        } else if input.starts_with("/./") {
            input = &input[2..];
        } else if input == "/." {
            input = "/";
        } else if input.starts_with("/../") || input == "/.." {
            input = if input == "/.." { "/" } else { &input[3..] };
            output.pop();
        } else if input == "." || input == ".." {
            input = "";
        } else {
            let start = usize::from(input.starts_with('/'));
            let end = input[start..]
                .find('/')
                .map_or(input.len(), |at| at + start);
            output.push(&input[..end]);
            input = &input[end..];
        }
    }
    output.concat()
}

/// Characters Java's `URI` accepts: ASCII graphic characters other than
/// `"<>\^`{|}`, each `%` with two hex digits, and other non-control,
/// non-space characters.
fn java_uri_text(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut at = 0;
    for character in text.chars() {
        let size = character.len_utf8();
        let ok = match character {
            '%' => bytes
                .get(at + 1..at + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)),
            '"' | '<' | '>' | '\\' | '^' | '`' | '{' | '|' | '}' => false,
            _ if character.is_ascii() => character.is_ascii_graphic(),
            _ => !character.is_control() && !character.is_whitespace(),
        };
        if !ok {
            return false;
        }
        at += size;
    }
    true
}

/// A key equal for URIs Java's `URI.equals` finds equal: the scheme and
/// host lowercased and every escape's hex digits uppercased.
fn java_uri_key(text: &str) -> Option<String> {
    let parts = UriParts::of(text)?;
    let escapes = |part: &str| {
        let mut out = String::with_capacity(part.len());
        let mut rest = part;
        while let Some(at) = rest.find('%') {
            out.push_str(&rest[..at]);
            let escape = rest.get(at..at + 3).unwrap_or(&rest[at..]);
            out.push_str(&escape.to_ascii_uppercase());
            rest = &rest[at + escape.len()..];
        }
        out.push_str(rest);
        out
    };
    let authority = parts.authority.map(|authority| {
        let (user, host) = match authority.rfind('@') {
            Some(at) => (&authority[..=at], &authority[at + 1..]),
            None => ("", authority),
        };
        format!("{}{}", escapes(user), host.to_ascii_lowercase())
    });
    Some(
        UriParts {
            scheme: None,
            authority: None,
            path: escapes(&parts.path),
            query: None,
            fragment: None,
        }
        .text()
            + &format!(
                "|{}|{}|{}|{}",
                parts
                    .scheme
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default(),
                authority.unwrap_or_default(),
                parts.query.map(escapes).unwrap_or_default(),
                parts.fragment.map(escapes).unwrap_or_default(),
            ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn timeline(
        entries: &[(Option<&str>, Option<&str>, Option<&str>)],
        period: Option<&str>,
        timescale: Option<&str>,
    ) -> Option<i64> {
        dash_segment_timeline(DashSegmentTimelineInput {
            prior: 0,
            entries: entries
                .iter()
                .map(|(t, d, r)| DashSegmentTimelineEntry {
                    t: t.map(str::to_owned),
                    d: d.map(str::to_owned),
                    r: r.map(str::to_owned),
                })
                .collect(),
            period_duration: period.map(str::to_owned),
            timescale: timescale.map(str::to_owned),
        })
    }

    /// The file limit is too large for vectors.
    #[test]
    fn timeline_elements_stop_at_the_file_limit() {
        let files = i64::from(dash_admission_limits().files);
        assert_eq!(dash_timeline_element(files - 1, 1), Some(files));
        assert_eq!(dash_timeline_element(files, 1), None);
        let repeat = (files - 1).to_string();
        assert_eq!(
            timeline(&[(None, Some("2"), Some(&repeat))], None, None),
            Some(files)
        );
        let repeat = files.to_string();
        assert_eq!(
            timeline(&[(None, Some("2"), Some(&repeat))], None, None),
            None
        );
    }

    #[test]
    fn scaling_follows_media3() {
        assert_eq!(scale_large_value(TIME_UNSET, 90_000, 1000), Some(i64::MIN));
        assert_eq!(scale_large_value(10_000, 90_000, 1000), Some(900_000));
        assert_eq!(scale_large_value(10_001, 3, 1000), Some(30));
        assert_eq!(scale_large_value(-10_001, 3, 1000), Some(-30));
    }
}
