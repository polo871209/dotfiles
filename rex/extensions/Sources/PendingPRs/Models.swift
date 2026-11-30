import Foundation

struct GitHubError: LocalizedError {
    let errorDescription: String?
}

struct PullRequest: Identifiable, Sendable {
    enum Stage: Int, CaseIterable, Sendable {
        case ready, action, waiting, draft
    }

    let repo: String
    let number: Int
    let title: String
    let url: URL
    let stage: Stage
    let updated: Date
    let reason: String
    let details: [String]
    /// The open PRs whose base branch is this PR's head branch.
    var stacked: [PullRequest] = []
    var id: URL { url }

    /// The PRs stacked on this one, depth first. A PR based directly on this one has depth 1.
    var descendants: [(pullRequest: PullRequest, depth: Int)] {
        stacked.flatMap { child in
            [(child, 1)] + child.descendants.map { ($0.pullRequest, $0.depth + 1) }
        }
    }

    var stack: [PullRequest] { [self] + descendants.map(\.pullRequest) }
}

struct StrayBranch: Identifiable, Sendable {
    enum Kind: Sendable {
        case merged, closed, never
    }

    let repo: String
    let name: String
    let committed: Date
    let kind: Kind
    let pullRequests: [Int]
    let url: URL
    var id: String { "\(repo)\t\(name)" }
}
