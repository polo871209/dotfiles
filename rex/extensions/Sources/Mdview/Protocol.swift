import Foundation

/// The one line that the `mdview` pane in `rex/init.lua` sends over the socket it keeps open.
struct Hello: Decodable, Sendable {
    struct Request: Decodable, Sendable {
        let path: String
        let session: String
        /// Where the `rex` CLI lives, because Rex starts from launchd with a bare PATH.
        let searchPath: String
    }

    let block: String
    let open: Request
}
