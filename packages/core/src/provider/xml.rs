//! A bounded, namespace-aware XML reader for provider manifests, as
//! Android's SAX parsers read them: elements with their resolved namespace
//! and their attributes (namespace declarations excluded), values with the
//! predefined and character references replaced and whitespace normalized.
//! A document type, an entity other than the predefined ones, a name or
//! character XML does not allow, unbalanced or repeated roots and anything
//! else that is not well formed is refused. Text content is checked, and
//! given to the visitor as written, its references replaced. The input is
//! bounded by the caller's byte limit and the reader never recurses, so
//! nesting costs one frame of the caller's own.

use quick_xml::NsReader;
use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{QName, ResolveResult};

/// One attribute of an element.
pub(crate) struct XmlAttribute {
    /// Its namespace; empty for an unprefixed attribute.
    pub namespace: String,
    pub local: String,
    pub value: String,
}

/// One element's start.
pub(crate) struct XmlStart {
    /// Its namespace; empty when it has none.
    pub namespace: String,
    pub local: String,
    pub attributes: Vec<XmlAttribute>,
}

impl XmlStart {
    /// The value of the attribute with no namespace and this local name.
    pub fn plain(&self, local: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|attribute| attribute.namespace.is_empty() && attribute.local == local)
            .map(|attribute| attribute.value.as_str())
    }
}

/// What a reader's visitor sees, in document order.
pub(crate) enum XmlEvent<'a> {
    Start(&'a XmlStart),
    End,
    /// A piece of the open element's text: character data, a CDATA
    /// section's content or a replaced reference, in order.
    Text(&'a str),
}

/// Why reading stopped: the document is not well formed, or the visitor
/// refused it.
pub(crate) enum XmlStop<R> {
    Malformed,
    Refused(R),
}

/// XML 1.0's `Char`.
fn xml_char(character: char) -> bool {
    matches!(character,
        '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..='\u{10FFFF}')
}

fn name_start(character: char) -> bool {
    matches!(character,
        'A'..='Z' | '_' | 'a'..='z' | '\u{C0}'..='\u{D6}' | '\u{D8}'..='\u{F6}' | '\u{F8}'..='\u{2FF}'
        | '\u{370}'..='\u{37D}' | '\u{37F}'..='\u{1FFF}' | '\u{200C}'..='\u{200D}' | '\u{2070}'..='\u{218F}'
        | '\u{2C00}'..='\u{2FEF}' | '\u{3001}'..='\u{D7FF}' | '\u{F900}'..='\u{FDCF}' | '\u{FDF0}'..='\u{FFFD}'
        | '\u{10000}'..='\u{EFFFF}')
}

fn name_char(character: char) -> bool {
    name_start(character)
        || matches!(character, '-' | '.' | '0'..='9' | '\u{B7}' | '\u{300}'..='\u{36F}' | '\u{203F}'..='\u{2040}')
}

/// A namespace-valid name: an NCName, or two joined by one colon.
fn qualified_name(name: &str) -> bool {
    let nc_name = |part: &str| {
        let mut characters = part.chars();
        characters.next().is_some_and(name_start) && characters.all(name_char)
    };
    match name.split_once(':') {
        Some((prefix, local)) => nc_name(prefix) && nc_name(local),
        None => nc_name(name),
    }
}

fn text(text: &str) -> Option<&str> {
    text.chars().all(xml_char).then_some(text)
}

/// An attribute value as a parser reports it: each literal tab, line feed,
/// carriage return or CRLF becomes a space, then references are replaced.
fn attribute_value(raw: &str) -> Option<String> {
    if raw.contains('<') {
        return None;
    }
    let normalized = raw.replace("\r\n", " ").replace(['\t', '\n', '\r'], " ");
    let value = quick_xml::escape::unescape(&normalized).ok()?.into_owned();
    value.chars().all(xml_char).then_some(value)
}

fn namespace(result: ResolveResult) -> Option<String> {
    match result {
        ResolveResult::Unbound => Some(String::new()),
        ResolveResult::Bound(namespace) => Some(namespace.0.to_owned()),
        ResolveResult::Unknown(_) => None,
    }
}

/// Whether each quoted attribute value is followed by whitespace or the
/// tag's end, as XML requires between attributes.
fn attributes_separated(raw: &[u8]) -> bool {
    let mut at = 0;
    while at < raw.len() {
        let quote = raw[at];
        if quote == b'"' || quote == b'\'' {
            let Some(length) = raw[at + 1..].iter().position(|byte| *byte == quote) else {
                return false;
            };
            at += length + 2;
            if raw
                .get(at)
                .is_some_and(|byte| !matches!(byte, b' ' | b'\t' | b'\n' | b'\r'))
            {
                return false;
            }
        } else {
            at += 1;
        }
    }
    true
}

fn start(reader: &NsReader<&[u8]>, element: &BytesStart) -> Option<XmlStart> {
    if !attributes_separated(element.attributes_raw().as_bytes()) {
        return None;
    }
    let qualified = element.name();
    let name = text(qualified.as_ref())?;
    if !qualified_name(name) {
        return None;
    }
    let local = name.rsplit(':').next()?.to_owned();
    let mut attributes = Vec::new();
    for attribute in element.attributes().with_checks(true) {
        let attribute = attribute.ok()?;
        let key = text(attribute.key.as_ref())?;
        if !qualified_name(key) {
            return None;
        }
        if key == "xmlns" || key.starts_with("xmlns:") {
            // XML 1.0 namespaces cannot unbind a prefix.
            if key != "xmlns" && attribute.value.is_empty() {
                return None;
            }
            continue;
        }
        let (resolved, _) = reader.resolver().resolve_attribute(QName(key));
        let value = attribute_value(text(&attribute.value)?)?;
        attributes.push(XmlAttribute {
            namespace: namespace(resolved)?,
            local: key.rsplit(':').next()?.to_owned(),
            value,
        });
    }
    // Namespace-aware parsers refuse two attributes with one expanded name.
    for (at, attribute) in attributes.iter().enumerate() {
        if attributes[..at].iter().any(|earlier| {
            earlier.namespace == attribute.namespace && earlier.local == attribute.local
        }) {
            return None;
        }
    }
    let (resolved, _) = reader.resolver().resolve_element(qualified);
    Some(XmlStart {
        namespace: namespace(resolved)?,
        local,
        attributes,
    })
}

/// Read a whole document, giving each element's start and end to `visit`
/// in order, until the visitor refuses or the document ends.
pub(crate) fn read_xml<R>(
    document: &str,
    mut visit: impl FnMut(XmlEvent) -> Result<(), R>,
) -> Result<(), XmlStop<R>> {
    let mut reader = NsReader::from_str(document);
    let config = reader.config_mut();
    config.expand_empty_elements = true;
    config.check_end_names = true;
    config.check_comments = true;
    config.trim_text(false);
    let mut depth = 0_usize;
    let mut rooted = false;
    let mut first = true;
    loop {
        let event = reader.read_event().map_err(|_| XmlStop::Malformed)?;
        let at_start = std::mem::replace(&mut first, false);
        match event {
            Event::Start(element) => {
                if depth == 0 && rooted {
                    return Err(XmlStop::Malformed);
                }
                let start = start(&reader, &element).ok_or(XmlStop::Malformed)?;
                rooted = true;
                depth += 1;
                visit(XmlEvent::Start(&start)).map_err(XmlStop::Refused)?;
            }
            Event::End(_) => {
                depth = depth.checked_sub(1).ok_or(XmlStop::Malformed)?;
                visit(XmlEvent::End).map_err(XmlStop::Refused)?;
            }
            Event::Empty(_) => return Err(XmlStop::Malformed),
            Event::Text(content) => {
                let content = text(&content).ok_or(XmlStop::Malformed)?;
                if content.contains("]]>")
                    || depth == 0
                        && !content
                            .chars()
                            .all(|c| matches!(c, ' ' | '\t' | '\n' | '\r'))
                {
                    return Err(XmlStop::Malformed);
                }
                if depth > 0 {
                    visit(XmlEvent::Text(content)).map_err(XmlStop::Refused)?;
                }
            }
            Event::GeneralRef(reference) => {
                let name = text(&reference).ok_or(XmlStop::Malformed)?;
                let replaced = match name {
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "amp" => Some('&'),
                    "apos" => Some('\''),
                    "quot" => Some('"'),
                    _ => reference
                        .resolve_char_ref()
                        .ok()
                        .flatten()
                        .filter(|character| xml_char(*character)),
                };
                let Some(replaced) = replaced.filter(|_| depth > 0) else {
                    return Err(XmlStop::Malformed);
                };
                let mut buffer = [0; 4];
                visit(XmlEvent::Text(replaced.encode_utf8(&mut buffer)))
                    .map_err(XmlStop::Refused)?;
            }
            Event::CData(content) => {
                let content = text(&content).filter(|_| depth > 0);
                let content = content.ok_or(XmlStop::Malformed)?;
                visit(XmlEvent::Text(content)).map_err(XmlStop::Refused)?;
            }
            Event::Comment(content) => {
                if text(&content).is_none() {
                    return Err(XmlStop::Malformed);
                }
            }
            Event::PI(instruction) => {
                let target = text(instruction.target()).ok_or(XmlStop::Malformed)?;
                if target.eq_ignore_ascii_case("xml") || text(&instruction).is_none() {
                    return Err(XmlStop::Malformed);
                }
            }
            Event::Decl(declaration) => {
                if !at_start || declaration.version().is_err() {
                    return Err(XmlStop::Malformed);
                }
            }
            Event::DocType(_) => return Err(XmlStop::Malformed),
            Event::Eof => {
                return if rooted && depth == 0 {
                    Ok(())
                } else {
                    Err(XmlStop::Malformed)
                };
            }
        }
    }
}
