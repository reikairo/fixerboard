import CryptoKit
import Foundation
import Security

// The saved representation is sealed by this Mac's Secure Enclave. The
// private signing scalar is never returned to this process.
func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}
guard CommandLine.arguments.count == 3 else { fail("Usage: device enroll|sign sealed-key-path") }
let mode = CommandLine.arguments[1]
let url = URL(fileURLWithPath: CommandLine.arguments[2])
guard SecureEnclave.isAvailable else { fail("This Mac needs a Secure Enclave") }
do {
    if mode == "enroll" {
        let key = try SecureEnclave.P256.Signing.PrivateKey()
        umask(0o077)
        try key.dataRepresentation.write(to: url, options: .withoutOverwriting)
        print(key.publicKey.pemRepresentation)
    } else if mode == "sign" {
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: url))
        let message = FileHandle.standardInput.readDataToEndOfFile()
        print(try key.signature(for: message).derRepresentation.base64EncodedString())
    } else { fail("Expected enroll or sign") }
} catch { fail(error.localizedDescription) }
