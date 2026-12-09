//! A strict JSON reader for the bodies Android checks before its decoder
//! (ABEMA's `ChannelJsonPreflight` and `MyListJsonPreflight`, Twitch's
//! Continue watching).

/// Why a strict JSON body was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StrictRefusal {
    /// Nesting deeper than the limit, or more values than the limit.
    Limit,
    /// Anything else: syntax, a repeated key, an unpaired surrogate escape or
    /// trailing input.
    Invalid,
}

/// Android's ABEMA preflight (`ChannelJsonPreflight`, `MyListJsonPreflight`),
/// scanned left to right so the first problem decides the refusal: strict
/// RFC 8259 syntax with only space, tab, CR and LF as white space (no
/// byte-order mark), no repeated decoded key in an object, no unpaired
/// surrogate escape, nesting at most `max_depth` below the root and at most
/// `max_values` values (keys are not values). Then, as Android's `org.json`
/// reads the checked body, an object member whose number is beyond a double
/// is refused; an array element is not. Numbers keep their JSON text.
pub(crate) fn parse(
    body: &str,
    max_depth: usize,
    max_values: usize,
) -> Result<Strict, StrictRefusal> {
    parse_within(
        body,
        Bounds {
            depth: max_depth,
            values: max_values,
            items: usize::MAX,
            finite: false,
            string_units: usize::MAX,
            number_chars: usize::MAX,
        },
    )
}

/// How far a strict body may reach.
pub(crate) struct Bounds {
    /// Nesting below the root.
    pub(crate) depth: usize,
    /// Values, keys excluded.
    pub(crate) values: usize,
    /// Elements in one array.
    pub(crate) items: usize,
    /// Every number, not only an object member's, must be within a double.
    pub(crate) finite: bool,
    /// UTF-16 units in one decoded string or key; more is a limit.
    pub(crate) string_units: usize,
    /// Characters in one number's text; more is a limit, found before the
    /// number is read as a double.
    pub(crate) number_chars: usize,
}

/// [`parse`] within `bounds`.
pub(crate) fn parse_within(body: &str, bounds: Bounds) -> Result<Strict, StrictRefusal> {
    scan(body, bounds, false)
}

/// [`parse_within`], except that an escaped surrogate need not pair, as
/// JavaScript's `JSON.parse` reads one: keys are told apart by their UTF-16
/// units, and an unpaired unit reads as U+FFFD.
pub(crate) fn parse_unpaired(body: &str, bounds: Bounds) -> Result<Strict, StrictRefusal> {
    scan(body, bounds, true)
}

fn scan(body: &str, bounds: Bounds, unpaired: bool) -> Result<Strict, StrictRefusal> {
    let mut scan = Scan {
        text: body.as_bytes(),
        source: body,
        offset: 0,
        values: 0,
        max_depth: bounds.depth,
        max_values: bounds.values,
        max_items: bounds.items,
        finite: bounds.finite,
        max_string_units: bounds.string_units,
        max_number_chars: bounds.number_chars,
        infinite_member: false,
        unpaired,
    };
    let value = scan.value(0)?;
    scan.whitespace();
    if scan.offset != scan.text.len() || scan.infinite_member {
        return Err(StrictRefusal::Invalid);
    }
    Ok(value)
}

/// A strictly parsed JSON value. Object fields keep their order and are unique.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Strict {
    Null,
    Bool(bool),
    /// The number's JSON text.
    Number(String),
    String(String),
    Array(Vec<Strict>),
    Object(Vec<(String, Strict)>),
}

impl Strict {
    /// An object's field.
    pub(crate) fn get(&self, key: &str) -> Option<&Strict> {
        match self {
            Strict::Object(fields) => fields
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value),
            _ => None,
        }
    }
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Strict::String(text) => Some(text),
            _ => None,
        }
    }
    pub(crate) fn as_array(&self) -> Option<&[Strict]> {
        match self {
            Strict::Array(items) => Some(items),
            _ => None,
        }
    }
    pub(crate) fn is_object(&self) -> bool {
        matches!(self, Strict::Object(_))
    }
    /// An integer that fits 64 bits, as Kotlin's `toLongOrNull` reads one.
    pub(crate) fn as_i64(&self) -> Option<i64> {
        match self {
            Strict::Number(text) if !text.contains(['.', 'e', 'E']) => text.parse().ok(),
            _ => None,
        }
    }
    /// An object's field names in order.
    pub(crate) fn keys(&self) -> Vec<&str> {
        match self {
            Strict::Object(fields) => fields.iter().map(|(name, _)| name.as_str()).collect(),
            _ => Vec::new(),
        }
    }
}

struct Scan<'a> {
    text: &'a [u8],
    /// The same body as text; `offset` is at a character boundary whenever
    /// a character is read from it.
    source: &'a str,
    offset: usize,
    values: usize,
    max_depth: usize,
    max_values: usize,
    max_items: usize,
    finite: bool,
    max_string_units: usize,
    max_number_chars: usize,
    infinite_member: bool,
    /// Whether an escaped surrogate may stand alone.
    unpaired: bool,
}

impl Scan<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.get(self.offset).copied()
    }

    fn take(&mut self, byte: u8) -> bool {
        let taken = self.peek() == Some(byte);
        if taken {
            self.offset += 1;
        }
        taken
    }

    fn whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.offset += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Result<Strict, StrictRefusal> {
        self.values += 1;
        if depth > self.max_depth || self.values > self.max_values {
            return Err(StrictRefusal::Limit);
        }
        self.whitespace();
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => self.string().map(Strict::String),
            Some(b't') => self.literal(b"true").map(|()| Strict::Bool(true)),
            Some(b'f') => self.literal(b"false").map(|()| Strict::Bool(false)),
            Some(b'n') => self.literal(b"null").map(|()| Strict::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err(StrictRefusal::Invalid),
        }
    }

    fn object(&mut self, depth: usize) -> Result<Strict, StrictRefusal> {
        self.offset += 1;
        self.whitespace();
        let mut fields: Vec<(String, Strict)> = Vec::new();
        if self.take(b'}') {
            return Ok(Strict::Object(fields));
        }
        let mut keys = std::collections::HashSet::new();
        loop {
            self.whitespace();
            if self.peek() != Some(b'"') {
                return Err(StrictRefusal::Invalid);
            }
            let units = self.units()?;
            if !keys.insert(units.clone()) {
                return Err(StrictRefusal::Invalid);
            }
            let key = self.decoded(&units)?;
            self.whitespace();
            if !self.take(b':') {
                return Err(StrictRefusal::Invalid);
            }
            let value = self.value(depth + 1)?;
            if let Strict::Number(text) = &value {
                self.infinite_member |= text.parse::<f64>().is_ok_and(f64::is_infinite);
            }
            fields.push((key, value));
            self.whitespace();
            if self.take(b'}') {
                return Ok(Strict::Object(fields));
            }
            if !self.take(b',') {
                return Err(StrictRefusal::Invalid);
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Strict, StrictRefusal> {
        self.offset += 1;
        self.whitespace();
        let mut items = Vec::new();
        if self.take(b']') {
            return Ok(Strict::Array(items));
        }
        loop {
            if items.len() >= self.max_items {
                return Err(StrictRefusal::Limit);
            }
            items.push(self.value(depth + 1)?);
            self.whitespace();
            if self.take(b']') {
                return Ok(Strict::Array(items));
            }
            if !self.take(b',') {
                return Err(StrictRefusal::Invalid);
            }
        }
    }

    /// The decoded string; escaped surrogates must pair unless unpaired ones
    /// are allowed. Past the unit limit it is a limit at once, before the
    /// rest of the string is read.
    fn string(&mut self) -> Result<String, StrictRefusal> {
        let units = self.units()?;
        self.decoded(&units)
    }

    fn decoded(&self, units: &[u16]) -> Result<String, StrictRefusal> {
        if self.unpaired {
            Ok(String::from_utf16_lossy(units))
        } else {
            String::from_utf16(units).map_err(|_| StrictRefusal::Invalid)
        }
    }

    /// A string's UTF-16 units, escapes decoded.
    fn units(&mut self) -> Result<Vec<u16>, StrictRefusal> {
        self.offset += 1;
        let mut units = Vec::new();
        loop {
            let Some(byte) = self.peek() else {
                return Err(StrictRefusal::Invalid);
            };
            match byte {
                b'"' => {
                    self.offset += 1;
                    return Ok(units);
                }
                0..=31 => return Err(StrictRefusal::Invalid),
                b'\\' => {
                    self.offset += 1;
                    let escaped = self.peek().ok_or(StrictRefusal::Invalid)?;
                    self.offset += 1;
                    let unit = match escaped {
                        b'"' | b'\\' | b'/' => u16::from(escaped),
                        b'b' => 0x08,
                        b'f' => 0x0c,
                        b'n' => 0x0a,
                        b'r' => 0x0d,
                        b't' => 0x09,
                        b'u' => {
                            let hex = self
                                .text
                                .get(self.offset..self.offset + 4)
                                .ok_or(StrictRefusal::Invalid)?;
                            let hex =
                                std::str::from_utf8(hex).map_err(|_| StrictRefusal::Invalid)?;
                            if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                                return Err(StrictRefusal::Invalid);
                            }
                            self.offset += 4;
                            u16::from_str_radix(hex, 16).map_err(|_| StrictRefusal::Invalid)?
                        }
                        _ => return Err(StrictRefusal::Invalid),
                    };
                    units.push(unit);
                    if units.len() > self.max_string_units {
                        return Err(StrictRefusal::Limit);
                    }
                }
                _ => {
                    // One whole UTF-8 character: the body is a `str`.
                    let character = self
                        .source
                        .get(self.offset..)
                        .and_then(|rest| rest.chars().next())
                        .ok_or(StrictRefusal::Invalid)?;
                    let mut buffer = [0; 2];
                    units.extend_from_slice(character.encode_utf16(&mut buffer));
                    self.offset += character.len_utf8();
                    if units.len() > self.max_string_units {
                        return Err(StrictRefusal::Limit);
                    }
                }
            }
        }
    }

    fn literal(&mut self, expected: &[u8]) -> Result<(), StrictRefusal> {
        if !self.text[self.offset..].starts_with(expected) {
            return Err(StrictRefusal::Invalid);
        }
        self.offset += expected.len();
        Ok(())
    }

    fn digit(&self) -> bool {
        self.peek().is_some_and(|byte| byte.is_ascii_digit())
    }

    fn digits(&mut self) -> Result<(), StrictRefusal> {
        if !self.digit() {
            return Err(StrictRefusal::Invalid);
        }
        while self.digit() {
            self.offset += 1;
        }
        Ok(())
    }

    fn number(&mut self) -> Result<Strict, StrictRefusal> {
        let start = self.offset;
        self.take(b'-');
        if !self.take(b'0') {
            if !matches!(self.peek(), Some(b'1'..=b'9')) {
                return Err(StrictRefusal::Invalid);
            }
            while self.digit() {
                self.offset += 1;
            }
        }
        if self.take(b'.') {
            self.digits()?;
        }
        if self.take(b'e') || self.take(b'E') {
            if !self.take(b'+') {
                self.take(b'-');
            }
            self.digits()?;
        }
        let text = std::str::from_utf8(&self.text[start..self.offset])
            .map_err(|_| StrictRefusal::Invalid)?;
        if text.len() > self.max_number_chars {
            return Err(StrictRefusal::Limit);
        }
        if self.finite && text.parse::<f64>().is_ok_and(f64::is_infinite) {
            return Err(StrictRefusal::Invalid);
        }
        Ok(Strict::Number(text.to_owned()))
    }
}
