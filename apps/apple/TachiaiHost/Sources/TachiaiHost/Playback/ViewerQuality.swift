import TachiaiCore

/// The viewer's Quality panel: each feed's video and sound, with the choices
/// and the words the core gives them.
extension ViewerModel {
    public struct Quality: Equatable, Sendable {
        public struct Choice: Equatable, Sendable {
            public let title: String
            public let checked: Bool
            /// Nil is the stream's default.
            let request: QualityRequest?
        }

        public struct Field: Equatable, Sendable {
            public let side: FeedSide
            public let kind: QualityKind
            public let choose: String
            public let spokenChoose: String
            public let choices: [Choice]
            public let readback: String
            public let capability: String
            public let spokenSave: String
            public let spokenReset: String
            public let enabled: Bool
        }

        public struct Feed: Equatable, Sendable {
            public let side: FeedSide
            public let label: String
            public let fields: [Field]
        }

        public let note: String
        public let save: String
        public let reset: String
        public let feeds: [Feed]
    }

    func shownQuality() -> Quality {
        func say(_ line: ViewerLine) -> String { viewerText(line: line).render() }
        return Quality(
            note: say(.qualityNote), save: say(.saveStreamDefault), reset: say(.resetStreamDefault),
            feeds: sides.map { side in
                let played = watch.player(side)?.quality
                return Quality.Feed(
                    side: side, label: watch.label(side), fields: [field(side, .video, played), field(side, .audio, played)])
            })
    }

    private func field(_ side: FeedSide, _ kind: QualityKind, _ played: QualityDetailsInput?) -> Quality.Field {
        func say(_ line: ViewerLine) -> String { viewerText(line: line).render() }
        let label = watch.label(side)
        let readback = watch.qualities.readback(side, kind)
        let control = played?.controls.first { $0.kind == kind }
        let field = qualityField(
            input: QualityFieldInput(
                kind: kind, readback: readback, actual: kind == .video ? played?.video : played?.audio, control: control,
                message: watch.qualities.message, busy: watch.qualities.saving || watch.busy))
        let choices = qualityChoices(readback: readback, control: control)
        return Quality.Field(
            side: side, kind: kind, choose: qualityFieldChooseText(field: field).render(),
            spokenChoose: say(
                .qualityChooseDescription(label: label, media: kind, scope: readback.scope, requested: readback.effective)),
            choices: zip(choices, qualityChoicesText(choices: choices)).map { choice, title in
                let request: QualityRequest? = switch choice.choice {
                case .streamDefault: nil
                case .auto: QualityRequest(track: nil)
                case .track(let track): QualityRequest(track: track)
                }
                return Quality.Choice(title: title.render(), checked: choice.checked, request: request)
            }, readback: qualityFieldReadbackText(field: field).render(),
            capability: qualityFieldCapabilityText(field: field).render(),
            spokenSave: say(.saveStreamDefaultDescription(label: label, media: kind)),
            spokenReset: say(.resetStreamDefaultDescription(label: label, media: kind)), enabled: field.enabled)
    }

    public func choose(_ choice: Quality.Choice, for field: Quality.Field) {
        watch.chooseQuality(choice.request, field.side, field.kind)
    }

    /// Saves the field's quality as its stream's default, or resets that.
    public func saveQuality(of field: Quality.Field, reset: Bool) {
        watch.saveQuality(field.side, field.kind, reset: reset)
    }
}
