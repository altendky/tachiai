//! The settings screens' English (#1317), with Android's wording: page
//! headings and their common actions, Providers, a provider's details
//! (Connection, its name, its account and Configured streams) and Find
//! streams' labels (`A/feature/connections/SettingsComponents.kt`,
//! `ProvidersScreen.kt`, `ProvidersActivity.kt`, `ManageStreamsActivity.kt`,
//! `ProviderPreferencesController.kt`, `AbemaAccountConnectionScreen.kt`,
//! `TwitchCatalogConnectionScreen.kt`, `TwitchActivationQr.kt`, `DeviceActivationQr.kt`,
//! `StreamManagementScreen.kt` and `StreamManagementController.kt`).
//!
//! Host text, such as a provider's or stream's name, enters as a field.
//! Accessibility labels are lines here too, so every host speaks alike.

use super::Text;
use crate::export;

/// The browse list's tab title when the catalog names none.
pub(crate) const BROWSE_ALL: &str = "All";

/// A line of the settings screens.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SettingsLine {
    // Headings and common actions.
    /// A page's Back.
    Back,
    BackToProviders,
    BackToStreams,
    /// An Info button's label, for the heading `title`.
    InfoAbout {
        title: String,
    },
    Close,
    Cancel,
    Delete,
    DeleteEllipsis,
    Done,
    Retry,
    Restart,
    Remove,
    Add,
    MoveEarlier,
    MoveLater,
    /// A reorderable row's place: the `index`th (from zero) of `count`.
    ListPosition {
        index: i64,
        count: i64,
    },
    Providers,
    Routes,

    // Providers.
    ProvidersHelp,
    ReadingProviderSetup,
    ProviderSetupUnreadable,
    ProviderSetupUnchanged,
    ProviderUnavailable,
    NoProviders,
    /// Adds an instance of `service`, such as "ABEMA".
    AddInstance {
        service: String,
    },
    RoutesImportSetup,
    ConfigureProvider {
        name: String,
    },
    ReorderProvider {
        name: String,
    },
    ProviderActions {
        name: String,
    },
    DeleteProvider {
        name: String,
    },
    DeleteProviderDetail,

    // A provider's Connection.
    Connection,
    ConnectionHelp,
    /// Appended to the Connection help: earlier routes awaiting review.
    EarlierRoutes {
        routes: String,
    },
    /// The Connection's status without a route.
    ChooseRoute,
    /// The Connection's empty route list.
    ChooseRouteLine,
    ChooseRouteToUse,
    ProfileUnavailable,
    RemoveRoute {
        route: String,
    },
    ReorderRoute {
        route: String,
    },
    /// A provider's route row: the `index`th (from zero) route, numbered.
    NumberedRoute {
        index: i64,
        route: String,
    },
    AddRoute,
    /// The Add route menu's label for `service`.
    AddServiceRoute {
        service: String,
    },
    /// An Add route menu item's label.
    AddRouteNamed {
        route: String,
    },
    SetupImportRoutes,
    SystemNetwork,
    SavedRouteUnavailable,
    RouteChoiceRequired,

    // A provider's name and unsaved changes.
    EditProviderName,
    Name,
    NameInvalid,
    /// Under a provider's heading while its name draft is invalid.
    FixInvalidName,
    SavingChanges,
    ChangesSaveAutomatically,
    /// The unsaved changes dialog's title.
    ChangesNotSaved,
    ChangesNotSavedRetry,
    /// `message`, then how a dialog's Close retries.
    CloseToRetry {
        message: String,
    },
    RetrySaving,
    DiscardUnsavedChanges,

    // A provider's account.
    AbemaAccount,
    TwitchAccount,
    AbemaAccountActions,
    SignInAgain,
    CheckConnection,
    ForgetAccountEllipsis,
    ForgetAccount,
    ForgetAbemaAccount,
    ForgetAbemaAccountDetail,
    OpenAccount,
    ConnectByEmail,
    /// A TV's ABEMA sign-in by the QR code ABEMA's phone app approves (#1989).
    SignInWithQrCode,
    SignInAgainWithQrCode,
    /// A TV's ABEMA sign-in by the account's ID and a one-time password
    /// (#2040).
    SignInWithIdAndOneTimePassword,
    SignInAgainWithIdAndOneTimePassword,
    SignInAgainByEmail,
    /// The ABEMA sign-in QR code's accessibility label.
    AbemaActivationQr,
    /// Above the ABEMA sign-in QR code: how to use it.
    AbemaActivationQrHelp,
    /// In place of an ABEMA sign-in QR code that could not be made or shown.
    AbemaActivationQrUnavailable,
    TwitchAccountHelp,
    ConnectTwitch,
    ReconnectTwitch,
    ValidateAccount,
    OpenTwitchActivation,
    ActivationCode {
        code: String,
    },
    TwitchActivationQr,
    /// Above the activation QR code: how to use it.
    TwitchActivationQrHelp,
    /// In place of an activation QR code that could not be made or shown.
    TwitchActivationQrUnavailable,
    /// Opens the account section again after it could not be opened.
    RetryOpeningTwitchConnection,

    // Configured streams.
    ConfiguredStreams,
    ConfiguredStreamsHelp,
    /// The Configured streams help's limit, `max` streams.
    StreamLimitHelp {
        max: i64,
    },
    AbemaCatalogHelp,
    TwitchCatalogHelp,
    AddLink,
    NoConfiguredStreams,
    ReorderStream {
        title: String,
    },
    MoveStreamEarlier {
        title: String,
    },
    MoveStreamLater {
        title: String,
    },
    /// A browsable stream's `action`, such as "Browse videos", for `title`.
    ActionFor {
        action: String,
        title: String,
    },
    RefreshMetadata {
        title: String,
    },
    RemoveStream {
        title: String,
    },
    RemoveStreamQuestion,
    RemoveStreamDetail {
        title: String,
    },
    ConfirmRemove {
        title: String,
    },
    AddByLink,
    ProviderLink,
    ResolvingStream,
    SavingStream,
    EditLink,

    // Manage streams (Android's ManageStreamsActivity) and its provider details.
    /// The provider details page's heading.
    ProviderDetails,
    ManageStreams,
    /// Manage streams' heading for one provider, by its name.
    ManageStreamsTitle {
        provider: String,
    },
    ReadingConfiguredStreams,
    SavingBeforeReturning,
    UpdatingProviderAccess,
    SharedPreviewUnavailable,
    SharedPreviewFailed,
    InstanceUnavailableReturn,
    StreamSettingsUnreadable,
    AccountChangesUnconfirmed,

    // Find streams.
    FindStreams,
    FindStreamsHelp,
    SearchStreams,
    SearchResults,
    /// The browse list's tab title when the catalog names none.
    BrowseAll,
    /// Back from a listing to `place`.
    BackTo {
        place: String,
    },
    BackToItems,
    BackToResults,
    BackToSearchResults,
    BackToLookupResults,
    Browse {
        title: String,
    },
    AddStream {
        title: String,
    },
    AlreadyAdded,
    NotAdded,
    RetryCatalog,
    ReadingStreams,
    SavingConfiguredStreams,
    DismissStreamNotice,
    /// Find streams' collection tabs' accessibility name.
    StreamCollections,

    // Adding an ABEMA item shared from another app.
    AddPublicAbemaItem,
    CancelAddingAbemaItem,
    SharedItemAvailabilityUnknown,
    ReadingAbemaProviders,
    /// The button choosing the provider instance `provider` (its inline name).
    ChooseProvider {
        provider: String,
    },
    /// Its accessibility name.
    ChooseProviderDescription {
        provider: String,
    },
    NoAbemaProviders,
    SharedItemDiscarded,
    SharedItemUnsupported,
    AbemaProvidersUnreadable,
    /// The iPhone Share extension before the updated app has been opened
    /// once, so its records are not yet where the extension can read them.
    OpenTachiaiFirst,
    SelectedProviderUnopenable,
}

/// The line's English.
#[export]
pub fn settings_text(line: SettingsLine) -> Text {
    use SettingsLine as L;
    Text::from(match line {
        L::Back => "Back".to_owned(),
        L::BackToProviders => "Back to providers".to_owned(),
        L::BackToStreams => "Back to streams".to_owned(),
        L::InfoAbout { title } => format!("Info about {title}"),
        L::Close => "Close".to_owned(),
        L::Cancel => "Cancel".to_owned(),
        L::Delete => "Delete".to_owned(),
        L::DeleteEllipsis => "Delete…".to_owned(),
        L::Done => "Done".to_owned(),
        L::Retry => "Retry".to_owned(),
        L::Restart => "Restart".to_owned(),
        L::Remove => "Remove".to_owned(),
        L::Add => "Add".to_owned(),
        L::MoveEarlier => "Move earlier".to_owned(),
        L::MoveLater => "Move later".to_owned(),
        L::ListPosition { index, count } => format!("{} of {count}", index.saturating_add(1)),
        L::Providers => "Providers".to_owned(),
        L::Routes => "Routes".to_owned(),

        L::ProvidersHelp => "Tap a provider to configure it. Drag its handle to change the saved \
            order, or use the handle's menu to move it earlier or later. The trailing menu removes \
            a provider from this setup after confirmation. Shared routes and other providers are \
            kept. Each provider instance has its own name, routes and account."
            .to_owned(),
        L::ReadingProviderSetup => "Reading provider setup…".to_owned(),
        L::ProviderSetupUnreadable => "Provider settings or routes could not be read. Nothing was \
            replaced. Close and reopen to retry."
            .to_owned(),
        L::ProviderSetupUnchanged => "Provider setup could not be changed. Nothing was replaced; \
            close and reopen to retry."
            .to_owned(),
        L::ProviderUnavailable => {
            "Selected provider instance is unavailable. Choose an existing instance.".to_owned()
        }
        L::NoProviders => "No providers configured.".to_owned(),
        L::AddInstance { service } => format!("Add {service} instance"),
        L::RoutesImportSetup => "Routes · import / setup".to_owned(),
        L::ConfigureProvider { name } => format!("Configure {name}"),
        L::ReorderProvider { name } => format!("Reorder provider: {name}"),
        L::ProviderActions { name } => format!("Provider actions: {name}"),
        L::DeleteProvider { name } => format!("Delete {name}?"),
        L::DeleteProviderDetail => "Remove this provider and its configured streams from this \
            setup? Shared routes and other providers are kept."
            .to_owned(),

        L::Connection => "Connection".to_owned(),
        L::ConnectionHelp => "Routes are tried in this order during startup. Only confirmed \
            transport availability failures can try another route; authentication, entitlement, \
            DRM, TLS and unknown failures stop. The successful route stays selected for this \
            session. Changes apply to this provider instance’s streams and account requests. \
            System network is used only when explicitly listed and includes any external VPN. \
            Missing profiles require repair. Earlier routes awaiting review are not alternatives."
            .to_owned(),
        L::EarlierRoutes { routes } => format!("Earlier routes requiring review: {routes}."),
        L::ChooseRoute => "Choose a route".to_owned(),
        L::ChooseRouteLine => "Choose a route.".to_owned(),
        L::ChooseRouteToUse => "Choose a route to use this provider.".to_owned(),
        L::ProfileUnavailable => "Profile unavailable · remove or restore it".to_owned(),
        L::RemoveRoute { route } => format!("Remove route: {route}"),
        L::ReorderRoute { route } => format!("Reorder route: {route}"),
        L::NumberedRoute { index, route } => format!("{}. {route}", index.saturating_add(1)),
        L::AddRoute => "Add route".to_owned(),
        L::AddServiceRoute { service } => format!("Add {service} route"),
        L::AddRouteNamed { route } => format!("Add route: {route}"),
        L::SetupImportRoutes => "Setup / import routes".to_owned(),
        L::SystemNetwork => "System network".to_owned(),
        L::SavedRouteUnavailable => "Saved route unavailable".to_owned(),
        L::RouteChoiceRequired => "Route choice required".to_owned(),

        L::EditProviderName => "Edit provider name".to_owned(),
        L::Name => "Name".to_owned(),
        L::NameInvalid => "Use a unique name, up to 64 printable characters.".to_owned(),
        L::FixInvalidName => "Edit name to fix an invalid name.".to_owned(),
        L::SavingChanges => "Saving changes…".to_owned(),
        L::ChangesSaveAutomatically => "Changes save automatically.".to_owned(),
        L::ChangesNotSaved => "Changes could not be saved".to_owned(),
        L::ChangesNotSavedRetry => "Changes could not be saved. Retry.".to_owned(),
        L::CloseToRetry { message } => format!("{message} Close to retry."),
        L::RetrySaving => "Retry saving".to_owned(),
        L::DiscardUnsavedChanges => "Discard unsaved changes".to_owned(),

        L::AbemaAccount => "ABEMA account".to_owned(),
        L::TwitchAccount => "Twitch account".to_owned(),
        L::AbemaAccountActions => "ABEMA account actions".to_owned(),
        L::SignInAgain => "Sign in again".to_owned(),
        L::CheckConnection => "Check connection".to_owned(),
        L::ForgetAccountEllipsis => "Forget account…".to_owned(),
        L::ForgetAccount => "Forget account".to_owned(),
        L::ForgetAbemaAccount => "Forget ABEMA account?".to_owned(),
        L::ForgetAbemaAccountDetail => "Disconnect this provider’s saved account access? \
            Configured streams, routes and the browser login are kept."
            .to_owned(),
        L::OpenAccount => "Open account".to_owned(),
        L::ConnectByEmail => "Connect by email".to_owned(),
        L::SignInWithQrCode => "Sign in with QR code".to_owned(),
        L::SignInAgainWithQrCode => "Sign in again with QR code".to_owned(),
        L::SignInWithIdAndOneTimePassword => "Sign in with ID and one-time password".to_owned(),
        L::SignInAgainWithIdAndOneTimePassword => {
            "Sign in again with ID and one-time password".to_owned()
        }
        L::SignInAgainByEmail => "Sign in again by email".to_owned(),
        L::AbemaActivationQr => "ABEMA sign-in QR code".to_owned(),
        L::AbemaActivationQrHelp => "Scan with your phone and approve the sign-in in the ABEMA \
            app. Check that ABEMA shows the code below."
            .to_owned(),
        L::AbemaActivationQrUnavailable => {
            "QR code unavailable. Cancel and sign in again, or connect by email.".to_owned()
        }
        L::TwitchAccountHelp => "Connect this provider for Following, stream discovery and \
            playback. The connection uses Twitch’s Smart TV identity and requests permission to \
            read the channels you follow. Other provider instances keep their own accounts.\n\n\
            Tachiai’s authorization requests use the saved route. The external consent browser \
            uses its own network and login. Return here after approving; polling pauses while \
            you are away and the original code expiry still applies.\n\n\
            Forget disconnects discovery and playback for this provider. Browser login, \
            configured streams, routes and other provider instances are retained."
            .to_owned(),
        L::ConnectTwitch => "Connect Twitch".to_owned(),
        L::ReconnectTwitch => "Reconnect Twitch".to_owned(),
        L::ValidateAccount => "Validate account".to_owned(),
        L::OpenTwitchActivation => "Open Twitch activation".to_owned(),
        L::ActivationCode { code } => format!("Your activation code: {code}"),
        L::TwitchActivationQr => "Twitch activation QR code".to_owned(),
        L::TwitchActivationQrHelp => "Scan with another device to open Twitch activation. If \
            Twitch asks for a code, enter the code below."
            .to_owned(),
        L::TwitchActivationQrUnavailable => {
            "QR code unavailable. Use the activation code or open a browser.".to_owned()
        }
        L::RetryOpeningTwitchConnection => "Retry opening Twitch connection".to_owned(),

        L::ConfiguredStreams => "Configured streams".to_owned(),
        L::ConfiguredStreamsHelp => {
            "Add items to your selection page. Changes stay in Tachiai and \
            do not change provider favorites. Drag a handle to reorder, or tap it for move \
            actions. Refresh reloads the same stream’s title, availability and scheduled start; \
            identity, order and quality are retained. It does not start playback or renew your \
            account. Removing asks for confirmation."
                .to_owned()
        }
        L::StreamLimitHelp { max } => format!(
            "Up to {max} streams can be configured. Remove an item to add another when the limit \
             is reached."
        ),
        L::AbemaCatalogHelp => "Browse channels and Schedule, search ABEMA, or paste a public \
            link. Open a series or season to choose an episode. Add saves the item to Tachiai, \
            including offline or future content. Playback depends on current provider access. \
            My List and History require a connected ABEMA account."
            .to_owned(),
        L::TwitchCatalogHelp => "Connect Twitch account in Providers for Following, channel \
            search, published replays and playback. Live channels is a live listing; search and \
            exact lookup also find offline channels. Without available account access, only bare \
            public Twitch video links can be imported; their metadata and playback are not \
            checked. Adding saves only to Tachiai. Playback availability is checked when opening \
            the viewer."
            .to_owned(),
        L::AddLink => "Add link".to_owned(),
        L::NoConfiguredStreams => {
            "No configured streams. Add an item below to show it on your selection page.".to_owned()
        }
        L::ReorderStream { title } => format!("Reorder {title}"),
        L::MoveStreamEarlier { title } => format!("Move {title} earlier"),
        L::MoveStreamLater { title } => format!("Move {title} later"),
        L::ActionFor { action, title } => format!("{action} for {title}"),
        L::RefreshMetadata { title } => format!("Refresh metadata for {title}"),
        L::RemoveStream { title } => format!("Remove {title}"),
        L::RemoveStreamQuestion => "Remove stream?".to_owned(),
        L::RemoveStreamDetail { title } => {
            format!("Remove “{title}” from your configured streams?")
        }
        L::ConfirmRemove { title } => format!("Confirm remove {title}"),
        L::AddByLink => "Add by URL or channel".to_owned(),
        L::ProviderLink => "Provider URL or channel".to_owned(),
        L::ResolvingStream => "Resolving stream".to_owned(),
        L::SavingStream => "Saving stream".to_owned(),
        L::EditLink => "Edit link".to_owned(),

        L::ProviderDetails => "Provider".to_owned(),
        L::ManageStreams => "Manage streams".to_owned(),
        L::ManageStreamsTitle { provider } => format!("{provider} · Manage streams"),
        L::ReadingConfiguredStreams => "Reading configured streams…".to_owned(),
        L::SavingBeforeReturning => "Saving configured streams before returning…".to_owned(),
        L::UpdatingProviderAccess => "Updating provider access…".to_owned(),
        L::SharedPreviewUnavailable => {
            "Shared preview is unavailable. Share the item again to continue.".to_owned()
        }
        L::SharedPreviewFailed => "Shared preview could not be opened. Nothing was added. Share \
            the item again to continue."
            .to_owned(),
        L::InstanceUnavailableReturn => {
            "Selected provider instance is unavailable. Return to providers.".to_owned()
        }
        L::StreamSettingsUnreadable => "Provider or stream settings could not be read. Nothing \
            was replaced. Retry or return to providers."
            .to_owned(),
        L::AccountChangesUnconfirmed => "Account changes could not be confirmed. Retry account \
            setup before leaving."
            .to_owned(),

        L::FindStreams => "Find streams".to_owned(),
        L::FindStreamsHelp => {
            "Browse, search or look up items to add to your configured streams.".to_owned()
        }
        L::SearchStreams => "Search streams".to_owned(),
        L::SearchResults => "Search results".to_owned(),
        L::BrowseAll => BROWSE_ALL.to_owned(),
        L::BackTo { place } => format!("Back to {place}"),
        L::BackToItems => "Back to items".to_owned(),
        L::BackToResults => "Back to results".to_owned(),
        L::BackToSearchResults => "Back to search results".to_owned(),
        L::BackToLookupResults => "Back to lookup results".to_owned(),
        L::Browse { title } => format!("Browse {title}"),
        L::AddStream { title } => format!("Add {title}"),
        L::AlreadyAdded => "Already added".to_owned(),
        L::NotAdded => "Not added".to_owned(),
        L::RetryCatalog => "Retry catalog".to_owned(),
        L::ReadingStreams => "Reading streams".to_owned(),
        L::SavingConfiguredStreams => "Saving configured streams".to_owned(),
        L::DismissStreamNotice => "Dismiss stream notice".to_owned(),
        L::StreamCollections => "Stream collections".to_owned(),

        L::AddPublicAbemaItem => "Add a public ABEMA item".to_owned(),
        L::CancelAddingAbemaItem => "Cancel adding ABEMA item".to_owned(),
        L::SharedItemAvailabilityUnknown => "Availability is unknown. Choose an ABEMA provider, \
            then preview and Add. Nothing has been saved."
            .to_owned(),
        L::ReadingAbemaProviders => "Reading ABEMA providers…".to_owned(),
        L::ChooseProvider { provider } => format!("Choose {provider}"),
        L::ChooseProviderDescription { provider } => format!("Choose provider: {provider}"),
        L::NoAbemaProviders => "No ABEMA providers are available. Return to Tachiai to \
            configure a provider."
            .to_owned(),
        L::SharedItemDiscarded => {
            "The shared item was discarded. Share the public link again to continue.".to_owned()
        }
        L::SharedItemUnsupported => "Share one bare public ABEMA link. Other text, rich text and \
            attachments are not supported."
            .to_owned(),
        L::AbemaProvidersUnreadable => {
            "ABEMA providers could not be read. Retry or cancel; nothing was saved.".to_owned()
        }
        L::OpenTachiaiFirst => "Open Tachiai once to finish its update, then Retry. Nothing \
            was saved."
            .to_owned(),
        L::SelectedProviderUnopenable => "The selected provider could not be opened. Retry to \
            choose again; nothing was saved."
            .to_owned(),
    })
}
