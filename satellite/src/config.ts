import Conf, { Schema } from 'conf'
import path from 'path'
import os from 'os'
import { customAlphabet } from 'nanoid'
import { SomeConnectionDetails } from './client/socketImplementations.js'
import { assertNever, DEFAULT_TCP_PORT, DEFAULT_WS_PORT } from './lib.js'
import debounceFn from 'debounce-fn'
import { setMaxListeners } from 'events'
import { randomUUID } from 'crypto'

const nanoidHex = customAlphabet('0123456789abcdef')

export type SatelliteConfigInstance = Conf<SatelliteConfig>

export interface SatelliteConfig {
	remoteProtocol: 'tcp' | 'ws'
	remoteIp: string
	remotePort: number
	remoteWsAddress: string
	remoteIpSecondary: string
	remotePortSecondary: number
	remoteWsAddressSecondary: string

	installationName: string

	restEnabled: boolean
	restPort: number

	mdnsEnabled: boolean

	surfacePluginsEnabled: Record<string, boolean>

	machineId: string
	detailedUsageEnabled: boolean
	dismissedUpdateVersion: string
	notifiedUpdateVersion: string
}

export const satelliteConfigSchema: Schema<SatelliteConfig> = {
	remoteProtocol: {
		type: 'string',
		enum: ['tcp', 'ws'],
		description: 'Protocol to use for connecting to Companion installation',
		default: 'tcp',
	},
	remoteIp: {
		type: 'string',
		description: 'Address of Companion installation',
		default: '127.0.0.1',
	},
	remotePort: {
		type: 'integer',
		description: 'Port number of Companion installation',
		minimum: 1,
		maximum: 65535,
		default: DEFAULT_TCP_PORT,
	},
	remoteWsAddress: {
		type: 'string',
		description: 'Websocket address of Companion installation',
		default: `ws://127.0.0.1:${DEFAULT_WS_PORT}`,
	},
	remoteIpSecondary: {
		type: 'string',
		description:
			'Optional secondary Companion installation address. When set, it is used automatically if the primary is unreachable',
		default: ``,
	},
	remotePortSecondary: {
		type: 'integer',
		description: 'Port number of the secondary Companion installation',
		minimum: 1,
		maximum: 65535,
		default: DEFAULT_TCP_PORT,
	},
	remoteWsAddressSecondary: {
		type: 'string',
		description: 'Optional secondary websocket address of a Companion installation, used for failover',
		default: '',
	},

	installationName: {
		type: 'string',
		description: 'Name for this Satellite installation',
		default: `Satellite ${os.hostname()} (${nanoidHex(8)})`,
	},

	restEnabled: {
		type: 'boolean',
		description: 'Enable HTTP api',
		default: true,
	},
	restPort: {
		type: 'integer',
		description: 'Port number to run HTTP server on',
		minimum: 1,
		maximum: 65535,
		default: 9999,
	},
	mdnsEnabled: {
		type: 'boolean',
		description: 'Enable mDNS announcement',
		default: true,
	},

	surfacePluginsEnabled: {
		type: 'object',
		patternProperties: {
			'': {
				type: 'boolean',
			},
		},
		description: 'Enabled Surface Plugins',
		default: {
			'elgato-stream-deck': true,
			loupedeck: true,
			'idisplay-infinitton': true,
			'mirabox-stream-dock': true,
		},
	},

	machineId: {
		type: 'string',
		description: 'Unique identifier for this installation, used for update checks and usage statistics',
		default: randomUUID(),
	},
	detailedUsageEnabled: {
		type: 'boolean',
		description: 'Enable reporting of detailed usage statistics',
		default: true,
	},
	dismissedUpdateVersion: {
		type: 'string',
		description: 'The available update version whose notice was dismissed by the user',
		default: '',
	},
	notifiedUpdateVersion: {
		type: 'string',
		description: 'The available update version which the desktop app last showed a notification for',
		default: '',
	},
}

export function ensureFieldsPopulated(store: Conf<SatelliteConfig>): void {
	// Note: This doesn't appear to do anything, as Conf is populated with defaults
	for (const [key, schema] of Object.entries<any>(satelliteConfigSchema)) {
		if (store.get(key) === undefined && schema.default !== undefined) {
			// Ensure values are written to disk
			store.set(key, schema.default)
		}
	}

	// Translate renamed plugins
	const enabledPlugins = store.get('surfacePluginsEnabled') ?? {}
	const renamedIds: Record<string, string> = {
		'elgato-streamdeck': 'elgato-stream-deck',
		infinitton: 'idisplay-infinitton',
	}
	for (const [oldId, newId] of Object.entries(renamedIds)) {
		if (enabledPlugins[newId] === undefined && enabledPlugins[oldId] !== undefined) {
			store.set(`surfacePluginsEnabled.${newId}`, !!enabledPlugins[oldId])
		}
	}

	// Ensure that the store with the filled in defaults is written to disk
	// eslint-disable-next-line no-self-assign
	store.store = store.store
}

export function openHeadlessConfig(rawConfigPath: string): Conf<SatelliteConfig> {
	const absoluteConfigPath = path.isAbsolute(rawConfigPath) ? rawConfigPath : path.join(process.cwd(), rawConfigPath)

	const appConfig = new Conf<SatelliteConfig>({
		schema: satelliteConfigSchema,
		configName: path.parse(absoluteConfigPath).name,
		projectName: 'companion-satellite',
		cwd: path.dirname(absoluteConfigPath),
	})
	setMaxListeners(0, appConfig.events)

	ensureFieldsPopulated(appConfig)
	return appConfig
}

export function getConnectionDetailsFromConfig(config: SatelliteConfigInstance): SomeConnectionDetails[] {
	const protocol = config.get('remoteProtocol')
	switch (protocol) {
		case 'tcp': {
			const primary: SomeConnectionDetails = {
				mode: 'tcp',
				host: config.get('remoteIp') || '127.0.0.1',
				port: config.get('remotePort') || DEFAULT_TCP_PORT,
			}
			const secondaryHost = config.get('remoteIpSecondary')
			if (secondaryHost) {
				return [
					primary,
					{
						mode: 'tcp',
						host: secondaryHost,
						port: config.get('remotePortSecondary') || DEFAULT_TCP_PORT,
					},
				]
			}
			return [primary]
		}
		case 'ws': {
			const primary: SomeConnectionDetails = {
				mode: 'ws',
				url: config.get('remoteWsAddress') || `ws://127.0.0.1:${DEFAULT_WS_PORT}`,
			}
			const secondaryUrl = config.get('remoteWsAddressSecondary')
			if (secondaryUrl) {
				return [primary, { mode: 'ws', url: secondaryUrl }]
			}
			return [primary]
		}
		default:
			assertNever(protocol)
			return [
				{
					mode: 'tcp',
					host: config.get('remoteIp'),
					port: config.get('remotePort'),
				},
			]
	}
}

export function listenToConnectionConfigChanges(config: SatelliteConfigInstance, tryConnect: () => void): void {
	const debounceConnect = debounceFn(tryConnect, { wait: 50, after: true, before: false })

	config.onDidChange('remoteProtocol', debounceConnect)
	config.onDidChange('remoteIp', debounceConnect)
	config.onDidChange('remotePort', debounceConnect)
	config.onDidChange('remoteWsAddress', debounceConnect)
	config.onDidChange('remoteIpSecondary', debounceConnect)
	config.onDidChange('remotePortSecondary', debounceConnect)
	config.onDidChange('remoteWsAddressSecondary', debounceConnect)
}
