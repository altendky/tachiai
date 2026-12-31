//! The Routes screen's English (#1317), with Android's wording
//! (`A/feature/connections/ConnectionProfilesScreen.kt` and
//! `ConnectionProfilesActivity.kt`). The route kinds' titles, the import
//! field's label, the Routes help and refused imports are the model's
//! (`packages/model/src/route/messages.rs`); its headings and common actions
//! are [`super::SettingsLine`].

use super::{Text, route_name};
use crate::{FailureRoute, RouteChoice, export};

/// A line of the Routes screen.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteSettingsLine {
    Processing,
    SetUpProton,
    ProtonSetup,
    ProtonSetupHelp,
    SetUpWindscribe,
    WindscribeSetup,
    WindscribeSetupHelp,
    ImportFile,
    EnterManually,
    CloseManualEntry,
    ManualImport,
    ManualImportHelp,
    PreviewImport,
    ImportPreview,
    SavingRoute,
    SavingRouteHelp,
    /// An imported or saved route's endpoint.
    Endpoint {
        endpoint: String,
    },
    /// A WireGuard route's public key.
    PublicKey {
        key: String,
    },
    CredentialsHidden,
    RouteName,
    NotConnected,
    SaveRoute,
    DiscardImport,
    SavedRoutes,
    NoSavedRoutes,
    SavedOnly,
    DeleteRoute {
        name: String,
    },
    DeleteRouteQuestion,
    DeleteRouteDetail {
        name: String,
    },
    // The screen's messages.
    HandoffUnreadable,
    ReadyToImport,
    FileImportTimedOut,
    ReviewBeforeSaving,
    SavedRoutesUnreadable,
    /// The web's Saved routes section while they could not be read.
    SavedRoutesUnavailable,
    Saved,
    SaveFailed,
    Deleted,
    DeleteFailed,
    ProtonUnavailable,
    WindscribeUnavailable,
}

/// The app whose wording a Routes text uses, where the approved wording
/// differs (#1660).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteTextPlatform {
    /// Android, the web and desktop.
    Shared,
    /// The iPhone and iPad app on an iPhone.
    Iphone,
    /// The same app on an iPad.
    Ipad,
    /// The Apple TV app, which has no browser or file picker: its Routes page
    /// has no Set up buttons, and its help's Proton and Windscribe steps say to
    /// download the file on another device and paste it into manual entry
    /// (#2039).
    AppleTv,
}

/// The line's English on `platform`: its own where it has one, otherwise
/// [`route_settings_text`]'s.
#[export]
pub fn route_settings_platform_text(line: RouteSettingsLine, platform: RouteTextPlatform) -> Text {
    match (&line, platform) {
        (
            RouteSettingsLine::ProtonSetupHelp,
            RouteTextPlatform::Iphone | RouteTextPlatform::Ipad,
        ) => Text::from(proton_setup_help("iOS")),
        // Proton offers no Apple TV option; its iOS configuration is the
        // same WireGuard file the Apple TV app takes.
        (RouteSettingsLine::ProtonSetupHelp, RouteTextPlatform::AppleTv) => {
            Text::from(television_proton_setup_help())
        }
        (RouteSettingsLine::WindscribeSetupHelp, RouteTextPlatform::AppleTv) => {
            Text::from(television_windscribe_setup_help())
        }
        _ => route_settings_text(line),
    }
}

/// Whether the Routes page offers Set up Proton and Set up Windscribe on
/// `platform`. They open the provider's site in a browser, which Apple TV
/// lacks; its page's help gives their steps instead (#2039).
#[export]
pub fn route_setup_offered(platform: RouteTextPlatform) -> bool {
    platform != RouteTextPlatform::AppleTv
}

/// The Apple TV help's last steps: an iPhone's keyboard can type into the
/// TV's field, and paste there.
const TELEVISION_PASTE: &str = "4. Here, choose Paste / enter manually, select the field, and \
    paste the text with your iPhone’s keyboard, which it offers while the field is open.\n\
    5. Preview and save here.";

fn television_proton_setup_help() -> String {
    format!(
        "1. On another device, such as your iPhone, sign in on Proton’s site in a browser.\n\
         2. Downloads → WireGuard configuration: select iOS and your desired server, then \
         Create and Download.\n\
         3. Open the downloaded file there and copy all of its text.\n\
         {TELEVISION_PASTE}\n\n\
         An export is a one-server profile, not access to the app’s automatic server selection."
    )
}

fn television_windscribe_setup_help() -> String {
    format!(
        "Paid Windscribe account required: Pro includes all locations; Build-A-Plan includes \
         your paid locations.\n\n\
         1. On another device, such as your iPhone, sign in on Windscribe’s site in a browser.\n\
         2. My Account → Config Generator → WireGuard: choose a location, a port (443 if \
         unsure), and a new key pair for this Apple TV.\n\
         3. Download Config, then open the downloaded file there and copy all of its text.\n\
         {TELEVISION_PASTE}\n\n\
         Choose WireGuard. Password-based OpenVPN exports and IKEv2 are unsupported. This \
         imports one configuration; it does not control Windscribe’s app or automatic server \
         selection."
    )
}

/// `option` is the one to choose on Proton's page under "Select platform".
fn proton_setup_help(option: &str) -> String {
    format!(
        "1. Sign in on Proton’s site in your browser.\n\
         2. Downloads → WireGuard configuration: select {option} and your desired server, then \
         Create and Download.\n\
         3. Open or share the downloaded file with Tachiai—not the web page.\n\
         4. Preview and save here. No filename renaming is needed.\n\n\
         An export is a one-server profile, not access to the app’s automatic server \
         selection. Use Import file if Open/Share is unavailable."
    )
}

/// The line's English.
#[export]
pub fn route_settings_text(line: RouteSettingsLine) -> Text {
    use RouteSettingsLine as L;
    Text::from(match line {
        L::Processing => "Processing…".to_owned(),
        L::SetUpProton => "Set up Proton".to_owned(),
        L::ProtonSetup => "Proton setup".to_owned(),
        L::ProtonSetupHelp => proton_setup_help("Android"),
        L::SetUpWindscribe => "Set up Windscribe".to_owned(),
        L::WindscribeSetup => "Windscribe setup".to_owned(),
        L::WindscribeSetupHelp => "Paid Windscribe account required: Pro includes all locations; \
            Build-A-Plan includes your paid locations.\n\n\
            1. Sign in on Windscribe’s site in your browser.\n\
            2. My Account → Config Generator → WireGuard: choose a location, a port (443 if \
            unsure), and a new key pair for this device.\n\
            3. Download Config, then open or share the downloaded file with Tachiai.\n\
            4. Preview and save here. Use Import file if Open/Share is unavailable.\n\n\
            Choose WireGuard. Password-based OpenVPN exports and IKEv2 are unsupported. This \
            imports one configuration; it does not control Windscribe’s app or automatic server \
            selection."
            .to_owned(),
        L::ImportFile => "Import file (fallback)".to_owned(),
        L::EnterManually => "Paste / enter manually".to_owned(),
        L::CloseManualEntry => "Close manual entry".to_owned(),
        L::ManualImport => "Manual import".to_owned(),
        L::ManualImportHelp => "Input is hidden because configurations can contain private keys \
            or proxy credentials."
            .to_owned(),
        L::PreviewImport => "Preview import".to_owned(),
        L::ImportPreview => "Import preview".to_owned(),
        L::SavingRoute => "Saving a route".to_owned(),
        L::SavingRouteHelp => "Saved locally with encryption, excluded from backups. The original \
            downloaded file remains outside Tachiai; delete it yourself after saving if no longer \
            needed."
            .to_owned(),
        L::Endpoint { endpoint } => format!("Endpoint: {endpoint}"),
        L::PublicKey { key } => format!("Public key: {key}"),
        L::CredentialsHidden => "Private keys and credentials: hidden".to_owned(),
        L::RouteName => "Route name".to_owned(),
        L::NotConnected => "Not connected or tested.".to_owned(),
        L::SaveRoute => "Save route".to_owned(),
        L::DiscardImport => "Discard import".to_owned(),
        L::SavedRoutes => "Saved routes".to_owned(),
        L::NoSavedRoutes => "No saved routes.".to_owned(),
        L::SavedOnly => "Saved only · not connected".to_owned(),
        L::DeleteRoute { name } => format!("Delete {name}"),
        L::DeleteRouteQuestion => "Delete route?".to_owned(),
        L::DeleteRouteDetail { name } => format!(
            "Delete {name} and its locally stored configuration? This does not revoke it at your \
             VPN or proxy provider or delete your downloaded file."
        ),
        L::HandoffUnreadable => "Could not read this handoff. Share or open one configuration \
            file with read permission; do not share the browser page."
            .to_owned(),
        L::ReadyToImport => "Ready to import. Nothing is connected automatically.".to_owned(),
        L::FileImportTimedOut => "File import timed out. Paste the configuration, or close and \
            reopen before trying another file source. Nothing was saved."
            .to_owned(),
        L::ReviewBeforeSaving => "Review before saving. No connection was started.".to_owned(),
        L::SavedRoutesUnreadable => "Saved connections could not be read. Nothing was replaced; \
            close and reopen to retry."
            .to_owned(),
        L::SavedRoutesUnavailable => "Saved routes unavailable.".to_owned(),
        L::Saved => "Connection saved locally. It is not connected or tested.".to_owned(),
        L::SaveFailed => "Could not save. Storage may be unavailable or full (8 profiles / 8 KiB \
            total). Nothing was replaced."
            .to_owned(),
        L::Deleted => "Local connection deleted.".to_owned(),
        L::DeleteFailed => {
            "Could not delete the saved connection. Close and reopen to retry.".to_owned()
        }
        L::ProtonUnavailable => "No browser could open Proton. Use your browser to visit \
            account.protonvpn.com → Downloads."
            .to_owned(),
        L::WindscribeUnavailable => "No browser could open Windscribe. Use your browser to visit \
            windscribe.com → My Account → Config Generator → WireGuard."
            .to_owned(),
    })
}

/// A configured route's display name for the route engine: the System
/// network's, or the saved route's own name. A host that cannot read a saved
/// route's name (the web keeps only its id) names it "Saved route".
#[export]
pub fn route_display_name(choice: RouteChoice, saved_name: Option<String>) -> String {
    match choice {
        RouteChoice::SystemNetwork => route_name(&FailureRoute::SystemNetwork).to_owned(),
        RouteChoice::Saved { .. } => saved_name.unwrap_or_else(|| "Saved route".to_owned()),
    }
}
