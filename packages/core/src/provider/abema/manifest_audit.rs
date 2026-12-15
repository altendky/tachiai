//! ABEMA's protected DASH manifests as Android admits them
//! (`AbemaRequestInitialization.kt`, `AbemaManifestTransitionPolicy.kt`):
//! the request initialization a manifest declares (its default key IDs, by
//! scope), the protection shapes a live refresh may keep, and the standard
//! common-system PSSH built from the key IDs. Declarations are classified,
//! never samples. No opaque payload, license URL or signature is read, and
//! nothing here holds or derives a key.
//!
//! The ABEMA DRM licence exchange stays one opaque initial exchange with a
//! fresh native CDM; these rules only decide which manifest may start or
//! continue it. Hosts must never print the key IDs or the shapes.

use std::collections::BTreeSet;

use crate::export;
use crate::feed::dash_manifest_limits;
use crate::provider::text::kotlin_space;
use crate::provider::xml::{XmlEvent, XmlStart, XmlStop, read_xml};

const MPD_NAMESPACE: &str = "urn:mpeg:dash:schema:mpd:2011";
const CENC_NAMESPACE: &str = "urn:mpeg:cenc:2013";
const COMMON_SCHEME: &str = "urn:mpeg:dash:mp4protection:2011";
const ZERO_ID: &str = "00000000-0000-0000-0000-000000000000";
/// Protection shapes and markers a manifest may carry.
const MAX_SHAPES: usize = 32;
const MAX_MARKERS: usize = 64;
const MAX_MARKER_UNITS: usize = 256;
const MAX_SCHEME_UNITS: usize = 256;
const MAX_VALUE_UNITS: usize = 64;

/// Why a manifest's request initialization was accepted or refused.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaInitializationReason {
    Accepted,
    NoDefaultId,
    Declaration,
    ByteLimit,
    ElementLimit,
    DepthLimit,
    AttributeLimit,
    RootOrHierarchy,
    ProtectionNamespaceOrScope,
    SchemeOrCipher,
    IdFormat,
    ZeroId,
    SameScopeConflict,
    IdLimit,
    XmlMalformed,
}

/// A manifest's request initialization: its reason, closed structural
/// counts from the part read (saturated at the element limit), and, when
/// accepted, its default key IDs in document order (lowercase canonical
/// UUIDs). Never print the key IDs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaInitialization {
    pub reason: AbemaInitializationReason,
    pub periods: i32,
    pub adaptation_sets: i32,
    pub protections: i32,
    pub default_id_declarations: i32,
    pub cenc_protections: i32,
    pub cbcs_protections: i32,
    pub other_protections: i32,
    pub kids: Vec<String>,
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Java's `\s`.
fn java_space(character: char) -> bool {
    matches!(character, ' ' | '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r')
}

/// A `<!DOCTYPE` or `<!ENTITY` declaration anywhere, in any case, as
/// Android's `<!\s*(?:DOCTYPE|ENTITY)\b` finds it.
fn declaration(document: &str) -> bool {
    let bytes = document.as_bytes();
    (0..bytes.len()).any(|at| {
        if bytes[at] != b'<' || bytes.get(at + 1) != Some(&b'!') {
            return false;
        }
        let mut next = at + 2;
        while bytes
            .get(next)
            .is_some_and(|byte| java_space(char::from(*byte)))
        {
            next += 1;
        }
        ["doctype", "entity"].iter().any(|word| {
            bytes.len() >= next + word.len()
                && bytes[next..next + word.len()].eq_ignore_ascii_case(word.as_bytes())
                && !document[next + word.len()..]
                    .chars()
                    .next()
                    .is_some_and(|character| character.is_alphanumeric() || character == '_')
        })
    })
}

/// A canonical UUID's text, lowercased.
fn canonical_uuid(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let shape = bytes.len() == 36
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        });
    shape.then(|| text.to_ascii_lowercase())
}

struct Frame {
    namespace: String,
    local: String,
    declared: Option<BTreeSet<String>>,
}

#[derive(Default)]
struct Counts {
    elements: usize,
    periods: i32,
    adaptation_sets: i32,
    protections: i32,
    default_id_declarations: i32,
    cenc: i32,
    cbcs: i32,
    other: i32,
}

/// Read a manifest's request initialization (`parseAbemaRequestInitialization`).
#[export]
pub fn abema_request_initialization(document: String) -> AbemaInitialization {
    let limits = dash_manifest_limits();
    let mut counts = Counts::default();
    let finish = |reason, counts: &Counts, kids: Vec<String>| AbemaInitialization {
        reason,
        periods: counts.periods,
        adaptation_sets: counts.adaptation_sets,
        protections: counts.protections,
        default_id_declarations: counts.default_id_declarations,
        cenc_protections: counts.cenc,
        cbcs_protections: counts.cbcs,
        other_protections: counts.other,
        kids,
    };
    // No DTD or declared entity may reach the parser; predefined XML
    // escapes remain valid.
    if document.len() > limits.bytes as usize {
        return finish(AbemaInitializationReason::ByteLimit, &counts, Vec::new());
    }
    if declaration(&document) {
        return finish(AbemaInitializationReason::Declaration, &counts, Vec::new());
    }
    let max_elements = limits.elements as usize;
    let max_kids = limits.key_ids as usize;
    let mut frames: Vec<Frame> = Vec::new();
    let mut kids: Vec<String> = Vec::new();
    let read = read_xml(&document, |event| {
        use AbemaInitializationReason as Reason;
        let element = match event {
            XmlEvent::End => {
                frames.pop();
                return Ok(());
            }
            XmlEvent::Start(element) => element,
            XmlEvent::Text(_) => return Ok(()),
        };
        counts.elements += 1;
        if counts.elements > max_elements {
            return Err(Reason::ElementLimit);
        }
        if frames.len() >= limits.depth as usize {
            return Err(Reason::DepthLimit);
        }
        if element.attributes.len() > limits.attributes as usize {
            return Err(Reason::AttributeLimit);
        }
        let dash = element.namespace == MPD_NAMESPACE;
        if dash {
            match element.local.as_str() {
                "Period" => counts.periods += 1,
                "AdaptationSet" => counts.adaptation_sets += 1,
                "ContentProtection" => {
                    counts.protections += 1;
                    match (element.plain("schemeIdUri"), element.plain("value")) {
                        (Some(COMMON_SCHEME), Some("cenc")) => counts.cenc += 1,
                        (Some(COMMON_SCHEME), Some("cbcs")) => counts.cbcs += 1,
                        _ => counts.other += 1,
                    }
                }
                _ => {}
            }
        }
        let parent = frames.last();
        let parent_is = |names: &[&str]| {
            parent.is_some_and(|parent| {
                parent.namespace == MPD_NAMESPACE && names.contains(&parent.local.as_str())
            })
        };
        match parent {
            None if !dash || element.local != "MPD" => return Err(Reason::RootOrHierarchy),
            Some(_) if dash => match element.local.as_str() {
                "MPD" => return Err(Reason::RootOrHierarchy),
                "Period" if !parent_is(&["MPD"]) => return Err(Reason::RootOrHierarchy),
                "AdaptationSet" if !parent_is(&["Period"]) => return Err(Reason::RootOrHierarchy),
                "Representation" if !parent_is(&["AdaptationSet"]) => {
                    return Err(Reason::RootOrHierarchy);
                }
                "ContentProtection" if !parent_is(&["AdaptationSet", "Representation"]) => {
                    return Err(Reason::ProtectionNamespaceOrScope);
                }
                _ => {}
            },
            _ => {}
        }
        let ids: Vec<_> = element
            .attributes
            .iter()
            .filter(|attribute| attribute.local == "default_KID")
            .collect();
        if !ids.is_empty() {
            counts.default_id_declarations =
                (counts.default_id_declarations as usize + ids.len()).min(max_elements) as i32;
            if ids.len() != 1
                || ids[0].namespace != CENC_NAMESPACE
                || !dash
                || element.local != "ContentProtection"
                || !parent_is(&["AdaptationSet", "Representation"])
            {
                return Err(Reason::ProtectionNamespaceOrScope);
            }
            if element.plain("schemeIdUri") != Some(COMMON_SCHEME)
                || element.plain("value") != Some("cenc")
            {
                return Err(Reason::SchemeOrCipher);
            }
            // Kotlin's trim, then split at runs of `\s`.
            let raw = ids[0].value.trim_matches(kotlin_space);
            let values: Vec<&str> = if raw.is_empty() {
                vec![""]
            } else {
                raw.split(java_space)
                    .filter(|value| !value.is_empty())
                    .collect()
            };
            // Cap even repeated inputs before reading identifiers.
            if !(1..=max_kids).contains(&values.len()) {
                return Err(Reason::IdLimit);
            }
            let declared = values
                .iter()
                .map(|value| canonical_uuid(value))
                .collect::<Option<Vec<String>>>()
                .ok_or(Reason::IdFormat)?;
            if declared.iter().any(|kid| kid == ZERO_ID) {
                return Err(Reason::ZeroId);
            }
            let set: BTreeSet<String> = declared.iter().cloned().collect();
            let parent = frames.last_mut().expect("a ContentProtection's parent");
            if parent
                .declared
                .as_ref()
                .is_some_and(|earlier| *earlier != set)
            {
                return Err(Reason::SameScopeConflict);
            }
            parent.declared = Some(set);
            for kid in declared {
                if !kids.contains(&kid) {
                    kids.push(kid);
                }
            }
            if kids.len() > max_kids {
                return Err(Reason::IdLimit);
            }
        }
        frames.push(Frame {
            namespace: element.namespace.clone(),
            local: element.local.clone(),
            declared: None,
        });
        Ok(())
    });
    match read {
        Err(XmlStop::Refused(reason)) => finish(reason, &counts, Vec::new()),
        Err(XmlStop::Malformed) => {
            finish(AbemaInitializationReason::XmlMalformed, &counts, Vec::new())
        }
        Ok(()) if kids.is_empty() => {
            finish(AbemaInitializationReason::NoDefaultId, &counts, Vec::new())
        }
        Ok(()) => finish(AbemaInitializationReason::Accepted, &counts, kids),
    }
}

/// A protection element's shape: its namespace, its parent's name, its
/// scheme and its value. Shapes are baseline-known, not recognized DRM systems.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AbemaProtectionShape {
    pub namespace: String,
    pub scope: String,
    pub scheme: String,
    pub value: Option<String>,
}

/// A DRM marker: a CENC-namespace or DRM-named element, or a key ID or
/// CENC-namespace attribute, with where it appeared.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AbemaProtectionMarker {
    pub attribute: bool,
    pub namespace: String,
    pub name: String,
    pub scope_namespace: String,
    pub scope: String,
}

struct Audit {
    shapes: BTreeSet<AbemaProtectionShape>,
    markers: BTreeSet<AbemaProtectionMarker>,
    marked: bool,
}

/// The second, non-expanding audit: every protection shape and DRM marker,
/// with MPD lookalikes in other namespaces refused. None refuses the manifest.
fn protection_audit(document: &str) -> Option<Audit> {
    let limits = dash_manifest_limits();
    if document.len() > limits.bytes as usize || declaration(document) {
        return None;
    }
    let mut frames: Vec<(String, String)> = Vec::new();
    let mut audit = Audit {
        shapes: BTreeSet::new(),
        markers: BTreeSet::new(),
        marked: false,
    };
    let read = read_xml(document, |event| -> Result<(), ()> {
        let element: &XmlStart = match event {
            XmlEvent::End => {
                frames.pop();
                return Ok(());
            }
            XmlEvent::Start(element) => element,
            XmlEvent::Text(_) => return Ok(()),
        };
        // The reader never recurses; this bounds its frames as the
        // initialization's audit does.
        if frames.len() >= limits.depth as usize {
            return Err(());
        }
        let (namespace, local) = (&element.namespace, &element.local);
        if ["MPD", "Period", "AdaptationSet", "Representation"].contains(&local.as_str())
            && namespace != MPD_NAMESPACE
        {
            return Err(());
        }
        if local == "ContentProtection" {
            audit.marked = true;
            let parent = frames.last().ok_or(())?;
            if namespace != MPD_NAMESPACE
                || parent.0 != MPD_NAMESPACE
                || !["AdaptationSet", "Representation"].contains(&parent.1.as_str())
            {
                return Err(());
            }
            let scheme = element.plain("schemeIdUri").ok_or(())?;
            let value = element.plain("value");
            if scheme.is_empty()
                || utf16_len(scheme) > MAX_SCHEME_UNITS
                || value.is_some_and(|value| utf16_len(value) > MAX_VALUE_UNITS)
            {
                return Err(());
            }
            audit.shapes.insert(AbemaProtectionShape {
                namespace: namespace.clone(),
                scope: parent.1.clone(),
                scheme: scheme.to_owned(),
                value: value.map(str::to_owned),
            });
            if audit.shapes.len() > MAX_SHAPES {
                return Err(());
            }
        }
        let mut marker = |attribute: bool, namespace: &str, name: &str, scope: (&str, &str)| {
            if [namespace, name, scope.0, scope.1]
                .iter()
                .any(|part| utf16_len(part) > MAX_MARKER_UNITS)
            {
                return Err(());
            }
            audit.marked = true;
            audit.markers.insert(AbemaProtectionMarker {
                attribute,
                namespace: namespace.to_owned(),
                name: name.to_owned(),
                scope_namespace: scope.0.to_owned(),
                scope: scope.1.to_owned(),
            });
            if audit.markers.len() > MAX_MARKERS {
                Err(())
            } else {
                Ok(())
            }
        };
        let lowered = local.to_lowercase();
        if namespace == CENC_NAMESPACE
            || ["pssh", "pro", "laurl", "license", "protectionheader"].contains(&lowered.as_str())
        {
            let scope = frames.last().map_or(("", ""), |(namespace, local)| {
                (namespace.as_str(), local.as_str())
            });
            marker(false, namespace, local, scope)?;
        }
        for attribute in &element.attributes {
            let lowered = attribute.local.to_lowercase();
            if lowered == "default_kid" || lowered == "kid" || attribute.namespace == CENC_NAMESPACE
            {
                marker(
                    true,
                    &attribute.namespace,
                    &attribute.local,
                    (namespace, local),
                )?;
            }
        }
        frames.push((namespace.clone(), local.clone()));
        Ok(())
    });
    read.ok().map(|()| audit)
}

/// Whether a manifest declares no protection at all: the protection audit
/// finds no protection element, key ID, CENC-namespace or DRM marker
/// anywhere. Like the transition rule, this classifies declarations, not
/// samples; it admits nothing (#557).
#[export]
pub fn abema_manifest_declares_no_protection(document: String) -> bool {
    protection_audit(&document).is_some_and(|audit| !audit.marked)
}

/// Whether a channel's first manifest, refused for playback, shows the
/// channel not airing (#557, Android's `abemaChannelManifestNotAiring`): a
/// well-formed manifest with at least one period that declares no key ID,
/// no protection element and no protection marker at all, as between
/// broadcasts. The startup still refuses it; only its message differs.
#[export]
pub fn abema_channel_not_airing(document: String) -> bool {
    let initialization = abema_request_initialization(document.clone());
    initialization.reason == AbemaInitializationReason::NoDefaultId
        && initialization.periods > 0
        && initialization.protections == 0
        && initialization.default_id_declarations == 0
        && abema_manifest_declares_no_protection(document)
}

/// What a live manifest refresh came to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaManifestTransitionVerdict {
    InitialProtected,
    SameProtection,
    NoDeclarations,
    XmlRefused,
    ProtectionRefused,
    IdSetChanged,
    ProtectedStartRequired,
}

/// A live source's manifest transitions: the key IDs its one license
/// exchange was bound to, and the protection baseline of its first
/// protected manifest. Never print it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaManifestTransitions {
    /// Lowercase canonical UUIDs, sorted.
    pub expected_kids: Vec<String>,
    pub baseline: Option<Vec<AbemaProtectionShape>>,
    pub baseline_markers: Vec<AbemaProtectionMarker>,
    pub verdict: AbemaManifestTransitionVerdict,
}

/// Transitions for a source bound to these key IDs: 1 to 16 canonical,
/// nonzero UUIDs. None refuses them.
#[export]
pub fn abema_manifest_transitions(expected_kids: Vec<String>) -> Option<AbemaManifestTransitions> {
    let kids = expected_kids
        .iter()
        .map(|kid| canonical_uuid(kid))
        .collect::<Option<BTreeSet<String>>>()?;
    if kids.is_empty()
        || kids.len() > dash_manifest_limits().key_ids as usize
        || kids.contains(ZERO_ID)
    {
        return None;
    }
    Some(AbemaManifestTransitions {
        expected_kids: kids.into_iter().collect(),
        baseline: None,
        baseline_markers: Vec::new(),
        verdict: AbemaManifestTransitionVerdict::ProtectedStartRequired,
    })
}

/// One refresh's outcome: whether the manifest is accepted, and the
/// transitions to pass with the next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaManifestTransition {
    pub accepted: bool,
    pub transitions: AbemaManifestTransitions,
}

/// Whether a live manifest refresh may replace the one playing
/// (`AbemaManifestTransitionPolicy.accepts`): the first must be protected
/// with exactly the bound key IDs; later ones keep those IDs and only the
/// first one's protection shapes and markers, or declare no protection at
/// all (a clear period, whose model must then carry no declarations).
#[export]
pub fn abema_manifest_transition(
    transitions: AbemaManifestTransitions,
    document: String,
) -> AbemaManifestTransition {
    use AbemaManifestTransitionVerdict as Verdict;
    let mut transitions = transitions;
    let mut decide = |verdict, accepted| {
        transitions.verdict = verdict;
        accepted
    };
    let initialization = abema_request_initialization(document.clone());
    let accepted = 'decide: {
        if !matches!(
            initialization.reason,
            AbemaInitializationReason::Accepted | AbemaInitializationReason::NoDefaultId
        ) {
            break 'decide decide(Verdict::XmlRefused, false);
        }
        // The first read bounded the document; this non-expanding audit
        // catches local-name lookalikes a player's parser could read differently.
        let Some(audit) = protection_audit(&document) else {
            break 'decide decide(Verdict::ProtectionRefused, false);
        };
        if initialization.reason == AbemaInitializationReason::NoDefaultId {
            if audit.marked {
                break 'decide decide(Verdict::ProtectionRefused, false);
            }
            if transitions.baseline.is_none() {
                break 'decide decide(Verdict::ProtectedStartRequired, false);
            }
            break 'decide decide(Verdict::NoDeclarations, true);
        }
        let kids: BTreeSet<&String> = initialization.kids.iter().collect();
        if kids != transitions.expected_kids.iter().collect() {
            break 'decide decide(Verdict::IdSetChanged, false);
        }
        match &transitions.baseline {
            Some(baseline) => {
                let known = audit.shapes.iter().all(|shape| baseline.contains(shape))
                    && audit
                        .markers
                        .iter()
                        .all(|marker| transitions.baseline_markers.contains(marker));
                if known {
                    decide(Verdict::SameProtection, true)
                } else {
                    decide(Verdict::ProtectionRefused, false)
                }
            }
            None => {
                transitions.baseline = Some(audit.shapes.into_iter().collect());
                transitions.baseline_markers = audit.markers.into_iter().collect();
                decide(Verdict::InitialProtected, true)
            }
        }
    };
    AbemaManifestTransition {
        accepted,
        transitions,
    }
}

/// The standard ISO BMFF version-1 common-system PSSH for these key IDs,
/// as lowercase hexadecimal, with no opaque data: no provider PSSH, license
/// field or proprietary algorithm. None refuses 0 or more than 16 IDs, or a
/// repeated, zero or non-canonical one.
#[export]
pub fn abema_common_pssh_hex(kids: Vec<String>) -> Option<String> {
    let canonical = kids
        .iter()
        .map(|kid| canonical_uuid(kid))
        .collect::<Option<Vec<String>>>()?;
    let distinct: BTreeSet<&str> = canonical.iter().map(String::as_str).collect();
    if canonical.is_empty()
        || canonical.len() > dash_manifest_limits().key_ids as usize
        || distinct.len() != canonical.len()
        || distinct.contains(ZERO_ID)
    {
        return None;
    }
    const COMMON_SYSTEM: &str = "1077efecc0b24d02ace33c1e52e2fb4b";
    let hex32 = |value: usize| format!("{value:08x}");
    let mut out = hex32(36 + 16 * canonical.len());
    out.push_str("70737368"); // pssh
    out.push_str("01000000"); // version 1, flags 0
    out.push_str(COMMON_SYSTEM);
    out.push_str(&hex32(canonical.len()));
    for kid in &canonical {
        out.extend(kid.chars().filter(|character| *character != '-'));
    }
    out.push_str(&hex32(0));
    Some(out)
}
