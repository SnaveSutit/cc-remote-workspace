import { watch } from 'chokidar'
import * as pathjs from 'node:path'
import clipboard from 'clipboardy'
import type { ServerWebSocket } from 'bun'

function getArg(flag: string, required: true): string
function getArg(flag: string, required?: false): string | undefined
function getArg(flag: string, required?: boolean): string | undefined {
	const index = Bun.argv.indexOf(flag)
	if (index === -1) {
		if (required) {
			throw new Error(`Missing required argument: ${flag}`)
		}
		return undefined
	}
	const value = Bun.argv.at(index + 1)
	if (!value) {
		throw new Error(`Missing value for argument: ${flag}`)
	}
	return value
}

interface WorkspaceSession {
	sessionId: string
	createdAt: Date
	host: string
	computerId: string
}

const SESSIONS = new Map<string, WorkspaceSession>()

function main() {
	const rootDirectory = pathjs.resolve(getArg('--root', true))
	const remoteRootDirectory = getArg('--remote-root', true)

	const server = Bun.serve({
		routes: {
			'/status': () => new Response('OK', { status: 200 }),

			'/request-session': req => {
				console.log('Session request received', req)

				const computerId = req.headers.get('cc-computer-id')
				if (!computerId) {
					console.error('Missing cc-computer-id header')
					return new Response('Missing cc-computer-id header', { status: 400 })
				}
				const host = req.headers.get('host')
				if (!host) {
					console.error('Missing host header')
					return new Response('Missing host header', { status: 400 })
				}
				const session: WorkspaceSession = {
					sessionId: Bun.randomUUIDv7('base64'),
					createdAt: new Date(),
					computerId,
					host,
				}
				const existingSession = SESSIONS.values().find(
					s => s.host === host && s.computerId === computerId
				)
				if (existingSession) {
					console.log(
						'Session already exists for this computer and host:',
						existingSession
					)
					return new Response('Session already exists for this computer and host', {
						status: 409,
					})
				}
				console.log('New session:', session)
				clipboard.writeSync(session.sessionId)
				console.log('Session ID copied to clipboard!')
				SESSIONS.set(session.sessionId, session)
				return new Response('OK', { status: 200 })
			},

			'/validate-session': req => {
				console.log('Session validation request received', req)
				const sessionId = req.headers.get('session-id')
				const computerId = req.headers.get('cc-computer-id')
				if (!sessionId || !computerId) {
					console.error('Missing session-id or cc-computer-id header')
					return new Response('Missing session-id or cc-computer-id header', {
						status: 400,
					})
				}
				const session = SESSIONS.get(sessionId)
				if (!session) {
					console.error('Invalid session ID:', sessionId)
					return new Response('Invalid session ID', { status: 404 })
				}
				if (session.computerId !== computerId) {
					console.error('Computer ID mismatch for session ID:', sessionId)
					return new Response('Computer ID mismatch', { status: 403 })
				}
				console.log('Session validated successfully for session ID:', sessionId)
				return new Response('OK', { status: 200 })
			},

			'/connect': req => {
				console.log('WebSocket connection request received', req)

				const sessionId = req.headers.get('session-id')
				if (!sessionId) {
					console.error('Missing session-id header')
					return new Response('Missing session-id header', { status: 400 })
				}

				const session = SESSIONS.get(sessionId)
				if (!session) {
					console.error('Invalid session ID:', sessionId)
					return new Response('Invalid session ID', { status: 404 })
				}

				const computerId = req.headers.get('cc-computer-id')
				if (!computerId) {
					console.error('Missing cc-computer-id header')
					return new Response('Missing cc-computer-id header', { status: 400 })
				}

				if (session.computerId !== computerId) {
					console.error('Computer ID mismatch for session ID:', sessionId)
					return new Response('Computer ID mismatch', { status: 403 })
				}

				if (server.upgrade(req, { data: session })) {
					console.log('WebSocket upgrade successful')
					return
				}

				console.error('WebSocket upgrade failed!\nRequest details:', req)
				return new Response('Upgrade Failed', { status: 500 })
			},
		},
		fetch(req, server) {
			return new Response('Not Found', { status: 404 })
		},
		websocket: {
			idleTimeout: 30,
			open(ws: ServerWebSocket<WorkspaceSession>) {
				console.log('WebSocket connection opened')
				ws.subscribe('file-created')
				ws.subscribe('file-changed')
				ws.subscribe('file-deleted')
			},
			message(ws, message) {
				console.log(`WebSocket message received: ${message}`)
			},
			close(ws: ServerWebSocket<WorkspaceSession>, code, reason) {
				console.log(`WebSocket connection closed: ${code} - ${reason}`)
				ws.unsubscribe('file-created')
				ws.unsubscribe('file-changed')
				ws.unsubscribe('file-deleted')
				SESSIONS.delete(ws.data.sessionId)
			},
		},
	})

	console.log(`Websocket server running at ${server.hostname}:${server.port}`)

	watch(rootDirectory, { ignoreInitial: true })
		.on('error', error => console.error(`Watcher error: ${error}`))
		.on('add', async path => {
			console.log(`File added: ${path}`)
			const remotePath = pathjs.join(
				remoteRootDirectory,
				pathjs.relative(rootDirectory, path)
			)
			const content = (await Bun.file(path).bytes()).toBase64()
			server.publish(
				'file-created',
				JSON.stringify({ type: 'file-created', path: remotePath, content })
			)
		})
		.on('change', async path => {
			console.log(`File changed: ${path}`)
			const remotePath = pathjs.join(
				remoteRootDirectory,
				pathjs.relative(rootDirectory, path)
			)
			const content = (await Bun.file(path).bytes()).toBase64()
			server.publish(
				'file-changed',
				JSON.stringify({ type: 'file-changed', path: remotePath, content })
			)
		})
		.on('unlink', async path => {
			console.log(`File deleted: ${path}`)
			const remotePath = pathjs.join(
				remoteRootDirectory,
				pathjs.relative(rootDirectory, path)
			)
			server.publish(
				'file-deleted',
				JSON.stringify({ type: 'file-deleted', path: remotePath })
			)
		})

	console.log(`Watching for file changes in: ${rootDirectory}`)
}

main()
