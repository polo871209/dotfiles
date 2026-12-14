struct Row: Decodable, Identifiable, Sendable {
    enum Target: Hashable, Sendable {
        case session(String)
        case dir(String)
    }

    let label: String
    let target: Target

    var id: Target { target }

    private enum CodingKeys: String, CodingKey {
        case kind, label, dir
        case sessionID = "session_id"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = try container.decode(String.self, forKey: .label)
        switch try container.decode(String.self, forKey: .kind) {
        case "session": target = .session(try container.decode(String.self, forKey: .sessionID))
        case "dir": target = .dir(try container.decode(String.self, forKey: .dir))
        case let kind:
            throw DecodingError.dataCorruptedError(
                forKey: .kind, in: container, debugDescription: "unknown row kind \(kind)")
        }
    }
}
