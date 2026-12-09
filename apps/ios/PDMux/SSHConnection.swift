import CryptoKit
import Foundation
import NIOCore
import NIOPosix
import NIOSSH

struct SSHEndpoint: Sendable {
    let host: String
    let port: Int
    let user: String

    init?(host: String, port: String, user: String) {
        let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = user.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
        guard !address.isEmpty, address.count <= 253, !user.isEmpty,
              address.unicodeScalars.allSatisfy({ !CharacterSet.whitespacesAndNewlines.contains($0) }),
              !address.contains("/"), !address.contains("@"),
              let port = Int(port), (1...65535).contains(port) else { return nil }
        self.host = address
        self.port = port
        self.user = user
    }

    var label: String { port == 22 ? host : "\(host):\(port)" }
    var trustKey: String { "ssh.host-key.\(host.lowercased()).\(port)" }
}

enum SSHAuthentication: Sendable {
    case password(String)
    case ed25519(Curve25519.Signing.PrivateKey)

    func delegate(user: String) -> NIOSSHClientUserAuthenticationDelegate {
        switch self {
        case .password(let password):
            SimplePasswordDelegate(username: user, password: password)
        case .ed25519(let key):
            PublicKeyAuthentication(user: user, key: NIOSSHPrivateKey(ed25519Key: key))
        }
    }
}

enum SSHFailure: Error, Equatable {
    case newHostKey(String)
    case hostKeyChanged(expected: String, presented: String)
    case unknownHostKey
    case shellRejected
    case overloaded
}

enum SSHEvent: Sendable {
    case ready
    case output(Data)
    case failed(SSHFailure)
    case ended
}

struct SSHConnection {
    private let parent: Channel
    private let shell: Channel

    static func connect(
        to endpoint: SSHEndpoint,
        authentication: SSHAuthentication,
        knownKey: String?,
        columns: Int,
        rows: Int,
        events: AsyncStream<SSHEvent>.Continuation
    ) async throws -> SSHConnection {
        let hostKeys = SSHHostKeyValidator(expected: knownKey, events: events)
        let bootstrap = ClientBootstrap(group: MultiThreadedEventLoopGroup.singleton)
            .connectTimeout(.seconds(10))
            .channelInitializer { channel in
                channel.eventLoop.makeCompletedFuture {
                    let ssh = NIOSSHHandler(
                        role: .client(.init(
                            userAuthDelegate: authentication.delegate(user: endpoint.user),
                            serverAuthDelegate: hostKeys
                        )),
                        allocator: channel.allocator,
                        inboundChildChannelInitializer: nil
                    )
                    try channel.pipeline.syncOperations.addHandler(ssh)
                    try channel.pipeline.syncOperations.addHandler(SSHConnectionEvents(events: events))
                }
            }
        let parent = try await bootstrap.connect(host: endpoint.host, port: endpoint.port).get()
        let deadline = parent.eventLoop.scheduleTask(in: .seconds(15)) {
            parent.close(promise: nil)
        }
        do {
            try Task.checkCancellation()
            let child: Channel = try await withTaskCancellationHandler {
                try await parent.eventLoop.flatSubmit { () -> EventLoopFuture<Channel> in
                    let handler: NIOSSHHandler
                    do { handler = try parent.pipeline.syncOperations.handler(type: NIOSSHHandler.self) }
                    catch { return parent.eventLoop.makeFailedFuture(error) }
                    let child = parent.eventLoop.makePromise(of: Channel.self)
                    handler.createChannel(child, channelType: .session) { channel, type in
                        guard type == .session else {
                            return channel.eventLoop.makeFailedFuture(SSHFailure.shellRejected)
                        }
                        return channel.eventLoop.makeCompletedFuture {
                            try channel.pipeline.syncOperations.addHandler(
                                SSHShellHandler(columns: columns, rows: rows, events: events)
                            )
                        }
                    }
                    return child.futureResult
                }.get()
            } onCancel: {
                parent.close(promise: nil)
            }
            deadline.cancel()
            return SSHConnection(parent: parent, shell: child)
        } catch {
            deadline.cancel()
            parent.close(promise: nil)
            throw error
        }
    }

    func send(_ bytes: ArraySlice<UInt8>) {
        guard shell.isWritable else { close(); return }
        let buffer = shell.allocator.buffer(bytes: bytes)
        shell.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(buffer)), promise: nil)
    }

    func resize(columns: Int, rows: Int) {
        let request = SSHChannelRequestEvent.WindowChangeRequest(
            terminalCharacterWidth: columns, terminalRowHeight: rows,
            terminalPixelWidth: 0, terminalPixelHeight: 0
        )
        shell.triggerUserOutboundEvent(request, promise: nil)
    }

    func close() { parent.close(promise: nil) }
}

private struct SSHHostKeyValidator: NIOSSHClientServerAuthenticationDelegate {
    let expected: String?
    let events: AsyncStream<SSHEvent>.Continuation

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        let fields = String(openSSHPublicKey: hostKey).split(separator: " ")
        guard fields.count == 2, let blob = Data(base64Encoded: String(fields[1])) else {
            events.yield(.failed(.unknownHostKey))
            validationCompletePromise.fail(SSHFailure.unknownHostKey)
            return
        }
        let value = Data(SHA256.hash(data: blob)).base64EncodedString()
            .trimmingCharacters(in: CharacterSet(charactersIn: "="))
        let fingerprint = "SHA256:\(value)"
        if expected == fingerprint {
            validationCompletePromise.succeed(())
        } else if let expected {
            let error = SSHFailure.hostKeyChanged(expected: expected, presented: fingerprint)
            events.yield(.failed(error))
            validationCompletePromise.fail(error)
        } else {
            events.yield(.failed(.newHostKey(fingerprint)))
            validationCompletePromise.fail(SSHFailure.newHostKey(fingerprint))
        }
    }
}

private final class PublicKeyAuthentication: NIOSSHClientUserAuthenticationDelegate {
    private let user: String
    private var key: NIOSSHPrivateKey?

    init(user: String, key: NIOSSHPrivateKey) {
        self.user = user
        self.key = key
    }

    func nextAuthenticationType(
        availableMethods: NIOSSHAvailableUserAuthenticationMethods,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        guard availableMethods.contains(.publicKey), let key else {
            nextChallengePromise.succeed(nil)
            return
        }
        self.key = nil
        nextChallengePromise.succeed(.init(username: user, serviceName: "", offer: .privateKey(.init(privateKey: key))))
    }
}

private final class SSHConnectionEvents: ChannelInboundHandler {
    typealias InboundIn = ByteBuffer
    let events: AsyncStream<SSHEvent>.Continuation

    init(events: AsyncStream<SSHEvent>.Continuation) { self.events = events }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        if let error = error as? SSHFailure { events.yield(.failed(error)) }
        events.finish()
        context.close(promise: nil)
    }

    func channelInactive(context: ChannelHandlerContext) {
        events.finish()
        context.fireChannelInactive()
    }
}

private final class SSHShellHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    private enum Stage { case pty, shell, ready }

    private let columns: Int
    private let rows: Int
    private let events: AsyncStream<SSHEvent>.Continuation
    private var stage: Stage = .pty

    init(columns: Int, rows: Int, events: AsyncStream<SSHEvent>.Continuation) {
        self.columns = columns
        self.rows = rows
        self.events = events
    }

    func channelActive(context: ChannelHandlerContext) {
        let request = SSHChannelRequestEvent.PseudoTerminalRequest(
            wantReply: true, term: "xterm-256color", terminalCharacterWidth: columns,
            terminalRowHeight: rows, terminalPixelWidth: 0, terminalPixelHeight: 0,
            terminalModes: .init([:])
        )
        context.triggerUserOutboundEvent(request, promise: nil)
        context.fireChannelActive()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is ChannelSuccessEvent:
            switch stage {
            case .pty:
                stage = .shell
                context.triggerUserOutboundEvent(SSHChannelRequestEvent.ShellRequest(wantReply: true), promise: nil)
            case .shell:
                stage = .ready
                events.yield(.ready)
            case .ready:
                break
            }
        case is ChannelFailureEvent:
            events.yield(.failed(.shellRejected))
            context.close(promise: nil)
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        guard case .byteBuffer(let bytes) = unwrapInboundIn(data).data else { return }
        if case .dropped = events.yield(.output(Data(bytes.readableBytesView))) {
            events.yield(.failed(.overloaded))
            context.close(promise: nil)
        }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        if let error = error as? SSHFailure { events.yield(.failed(error)) }
        context.close(promise: nil)
    }

    func channelInactive(context: ChannelHandlerContext) {
        events.yield(.ended)
        events.finish()
        context.fireChannelInactive()
    }
}
