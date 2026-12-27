//! Every `Secret::reveal` call site, reviewed.
//!
//! A secret leaves its `Secret` only where it is serialized to storage bytes,
//! checked against a rule, compared, or handed to a binding's `reveal_*`
//! function for a native effect (an HTTP header, a route configuration). A
//! new call site fails this test until it is reviewed and added here.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Source file (relative to `src`) and its number of `.reveal()` calls.
const REVIEWED: &[(&str, usize)] = &[
    // Storage serialization, rule checks, constant-time comparison and the
    // `reveal_*` binding functions (`Authorization` headers, revocation, and
    // ABEMA's device renewal body and `Cookie` header).
    ("grant/abema.rs", 22),
    ("grant/twitch.rs", 10),
    // Rule checks on decoded legacy tokens.
    ("legacy/android_grants.rs", 2),
    ("legacy/web_grants.rs", 3),
    // Version 1 profiles: recognizing the stored text's kind.
    ("legacy/android_routes.rs", 1),
    // Restoring a stored configuration; serializing to storage bytes.
    ("route/inventory.rs", 2),
    // Configuration and conflict keys, the WireGuard public key, WireGuard
    // admit rules, reveal_route_configuration for the route process, and the
    // OpenConnect parts and key (reveal_openconnect_key) and the transport
    // values (reveal_route_transport) for the route process.
    ("route/mod.rs", 7),
];

fn count(directory: &Path, root: &Path, found: &mut BTreeMap<String, usize>) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            count(&path, root, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            let text = fs::read_to_string(&path).unwrap();
            let calls = text.matches(".reveal()").count();
            if calls > 0 {
                let relative = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                found.insert(relative, calls);
            }
        }
    }
}

#[test]
fn reveal_call_sites_are_reviewed() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = BTreeMap::new();
    count(&root, &root, &mut found);
    let reviewed: BTreeMap<String, usize> = REVIEWED
        .iter()
        .filter(|(_, calls)| *calls > 0)
        .map(|(file, calls)| ((*file).to_owned(), *calls))
        .collect();
    assert_eq!(
        found, reviewed,
        "`.reveal()` call sites changed; review each new use and update REVIEWED"
    );
}
