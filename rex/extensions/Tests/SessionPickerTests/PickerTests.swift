import Foundation
import Testing

@testable import SessionPicker

@Test func requestDecodesSessionAndDirRows() throws {
    let json = #"""
        {"client":"client:1","session":"session:1","path":"/bin","rows":[
          {"kind":"session","session_id":"session:2","label":"~/api"},
          {"kind":"dir","dir":"/Users/me/web","label":"~/web"}]}
        """#
    let request = try JSONDecoder().decode(PickerRequest.self, from: Data(json.utf8))
    #expect(request.rows.map(\.target) == [.session("session:2"), .dir("/Users/me/web")])
}
