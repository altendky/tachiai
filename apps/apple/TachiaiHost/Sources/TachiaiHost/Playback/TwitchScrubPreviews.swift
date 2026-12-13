import Foundation
import TachiaiCore

/// Reads a public file over HTTPS: at most `limit` bytes of a 200 answer,
/// without following a redirect; nil for anything else.
public protocol PublicFiles: Sendable {
    func read(_ url: String, limit: Int, accept: String) async -> Data?
}

/// A Twitch video's seek previews (Android's `TwitchSeekPreviews.kt`). The
/// requests carry no account's token. The addresses, the storyboard and which
/// sheets may be read are the core's.
public actor TwitchScrubPreviews: ScrubPreviewSource {
    private let video: String
    private let exchange: any TwitchExchange
    private let files: any PublicFiles
    private var storyboard: (url: String, sheets: [String])?

    /// Nil for a stream that is not a Twitch replay.
    public init?(_ stream: ChosenStream, exchange: any TwitchExchange, files: any PublicFiles) {
        guard case .twitchVideo = stream.feed.playback else { return nil }
        video = stream.feed.resource.identity
        self.exchange = exchange
        self.files = files
    }

    public func layout() async -> ScrubSheetGeometry? {
        let limits = twitchSeekPreviewLimits()
        guard let body = twitchSeekPreviewsRequest(videoId: video),
            let headers = revealTwitchGqlHeaders(request: .seekPreviews, accessToken: nil),
            let answer = try? await exchange.send(
                TwitchRequest(
                    api: .gql, url: twitchGqlUrl(), body: body, headers: headers, answerBytes: Int(limits.answerBytes))),
            let url = twitchSeekPreviewsUrl(status: answer.status, body: answer.body ?? "", videoId: video),
            let file = await files.read(url, limit: Int(limits.storyboardBytes), accept: "application/json"),
            let found = twitchStoryboard(infoUrl: url, body: String(decoding: file, as: UTF8.self), videoId: video)
        else { return nil }
        storyboard = (url, found.sheetUrls)
        return found.geometry
    }

    public func sheet(_ index: Int) async -> Data? {
        guard let storyboard, storyboard.sheets.indices.contains(index) else { return nil }
        let url = storyboard.sheets[index]
        guard twitchStoryboardSpriteAllowed(infoUrl: storyboard.url, videoId: video, url: url) else { return nil }
        return await files.read(url, limit: Int(twitchSeekPreviewLimits().sheetBytes), accept: "image/*")
    }
}
