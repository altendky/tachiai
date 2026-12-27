//! Open-source licenses (#879), with Android's wording
//! (`A/feature/licenses/OpenSourceLicensesActivity.kt` and
//! `OpenSourceLicenses.kt`): the page's lines, Tachiai's own license files,
//! where the source is, and how shipped notices are grouped and ordered.

use super::Text;
use crate::export;

/// Where Tachiai's source is.
pub const SOURCE_CODE_URL: &str = "https://github.com/altendky/tachiai";

/// A line of the open-source licenses page.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LicensesLine {
    /// The page's heading.
    Title,
    /// An opened notice's Back.
    BackToLicenses,
    /// Tachiai's own section.
    Tachiai,
    TachiaiLicensed,
    SourceCode,
    /// Where the source is.
    SourceCodeAt {
        url: String,
    },
    /// The exact source a numbered build was built from.
    CorrespondingSource {
        url: String,
    },
    ThirdPartyNotices,
    NoticesUnreadable,
    NoticeUnreadable,
    /// While the notices are read (the web, which reads them over the network).
    Loading,
    /// A notice path the build does not ship (the web, whose address names it).
    NoticeNotShipped,
}

/// The line's English.
#[export]
pub fn licenses_text(line: LicensesLine) -> Text {
    use LicensesLine as L;
    Text::from(match line {
        L::Title => "Open-source licenses".to_owned(),
        L::BackToLicenses => "Back to open-source licenses".to_owned(),
        L::Tachiai => "Tachiai".to_owned(),
        L::TachiaiLicensed => {
            "Tachiai is licensed under MIT OR Apache-2.0, at your option.".to_owned()
        }
        L::SourceCode => "Source code".to_owned(),
        L::SourceCodeAt { url } => format!("Source code: {url}"),
        L::CorrespondingSource { url } => {
            format!("Corresponding source for this build, including its native components: {url}")
        }
        L::ThirdPartyNotices => "Third-party notices".to_owned(),
        L::NoticesUnreadable => "The third-party notices could not be read.".to_owned(),
        L::NoticeUnreadable => "This notice could not be read.".to_owned(),
        L::Loading => "Loading…".to_owned(),
        L::NoticeNotShipped => "This notice is not part of this build.".to_owned(),
    })
}

/// Tachiai's own license files, as shipped notice paths, in the order shown.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LicenseSource {
    /// Where the source is.
    pub url: String,
    /// Tachiai's own license files' paths.
    pub own: Vec<String>,
}

/// Where the source is and Tachiai's own license files.
#[export]
pub fn license_source() -> LicenseSource {
    LicenseSource {
        url: SOURCE_CODE_URL.to_owned(),
        own: ["LICENSE-MIT", "LICENSE-APACHE"]
            .map(|name| format!("tachiai-core-licenses/tachiai/{name}"))
            .to_vec(),
    }
}

/// A numbered build's corresponding source: the exact commit it was built
/// from. Other builds, and a commit that is not a full lowercase hash, name
/// none.
#[export]
pub fn corresponding_source_url(release_number: i64, commit: String) -> Option<String> {
    (release_number > 0
        && commit.len() == 40
        && commit
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
    .then(|| format!("{SOURCE_CODE_URL}/tree/{commit}"))
}

/// A shipped notice file: the group it is listed under, its path and its
/// label.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LicenseFile {
    pub group: String,
    pub path: String,
    pub label: String,
}

/// A shipped notice file by its path under the app's licenses: listed under
/// its tree's name, labelled by its path below it. `desktop/` holds the
/// desktop package's own notices, whose `native` tree is named
/// `native-licenses`.
#[export]
pub fn license_file(path: String) -> LicenseFile {
    let (desktop, below) = match path.strip_prefix("desktop/") {
        Some(below) => (true, below),
        None => (false, path.as_str()),
    };
    let (root, label) = match below.split_once('/') {
        Some((root, label)) if !label.is_empty() => (root, label),
        _ => (below, below),
    };
    let group = if desktop && root == "native" {
        "native-licenses"
    } else {
        root
    };
    LicenseFile {
        group: group.to_owned(),
        label: label.to_owned(),
        path,
    }
}

/// A notice's label outside its group: Tachiai's own license files
/// ([`license_source`]) by their file name, any other by [`license_file`].
#[export]
pub fn license_label(path: String) -> String {
    if license_source().own.contains(&path) {
        path.rsplit('/').next().unwrap_or(&path).to_owned()
    } else {
        license_file(path).label
    }
}

/// A group of notices, in the order shown.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LicenseGroup {
    pub name: String,
    pub files: Vec<LicenseFile>,
}

/// The shipped notices grouped as listed: groups by name, files by label,
/// both in Unicode code-point order.
#[export]
pub fn license_groups(files: Vec<LicenseFile>) -> Vec<LicenseGroup> {
    let mut groups: Vec<LicenseGroup> = Vec::new();
    for file in files {
        match groups.iter_mut().find(|group| group.name == file.group) {
            Some(group) => group.files.push(file),
            None => groups.push(LicenseGroup {
                name: file.group.clone(),
                files: vec![file],
            }),
        }
    }
    // A UTF-8 string's order is its code points' order.
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    for group in &mut groups {
        group.files.sort_by(|a, b| a.label.cmp(&b.label));
    }
    groups
}
