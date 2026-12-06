/* eslint-disable n/no-extraneous-import */
/* eslint-disable n/no-process-exit */
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { fs, usePowerShell, argv, $ } from 'zx'
import electronBuilder from 'electron-builder'
import { fetchBuiltinSurfaceModules } from './fetch_builtin_modules.mts'
import { fetchNodejs, platformInfoFromStrings } from './fetch_nodejs.mts'
import { buildSurfaceThreadEntrypoint } from './build_thread.mts'

if (process.platform === 'win32') {
	usePowerShell() // to enable powershell
}

const platform = argv._[0] || `${process.platform}-${process.arch}`

let platformInfo: { platform: string; arch: electronBuilder.Arch }
// let nodePreGypArgs: string[] = []

console.log(`Building for platform: ${platform}`)

if (platform === 'mac-x64' || platform === 'darwin-x64') {
	platformInfo = { platform: 'mac', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=darwin', '--target_arch=x64', '--target_libc=unknown']
} else if (platform === 'mac-arm64' || platform === 'darwin-arm64') {
	platformInfo = { platform: 'mac', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=darwin', '--target_arch=arm64', '--target_libc=unknown']
} else if (platform === 'win-x64' || platform === 'win32-x64') {
	platformInfo = { platform: 'win', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=win32', '--target_arch=x64', '--target_libc=unknown']
} else if (platform === 'win-arm64' || platform === 'win32-arm64') {
	platformInfo = { platform: 'win', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=win32', '--target_arch=arm64', '--target_libc=unknown']
} else if (platform === 'linux-x64') {
	platformInfo = { platform: 'linux', arch: electronBuilder.Arch.x64 }
	// nodePreGypArgs = ['--target_platform=linux', '--target_arch=x64', '--target_libc=glibc']
} else if (platform === 'linux-arm64') {
	platformInfo = { platform: 'linux', arch: electronBuilder.Arch.arm64 }
	// nodePreGypArgs = ['--target_platform=linux', '--target_arch=arm64', '--target_libc=glibc']
} else {
	console.error('Unknown platform')
	process.exit(1)
}

// Download Node.js binary for the target platform
const nodePlatformInfo = platformInfoFromStrings(
	platform.startsWith('win')
		? 'win32'
		: platform.startsWith('mac') || platform.startsWith('darwin')
			? 'darwin'
			: 'linux',
	platform.split('-').pop()!,
)
const nodeVersions = await fetchNodejs(nodePlatformInfo)

// Download surface modules
const builtinSurfaceCacheDir = await fetchBuiltinSurfaceModules()

// Build the surface-thread entrypoint bundle
console.log('Building surface thread entrypoint')
await buildSurfaceThreadEntrypoint()

// HACK: skip this as it is trying to rebuild everything from source and failing
// if (!platform) {
// 	// If for our own platform, make sure the correct deps are installed
// 	await $`electron-builder install-app-deps`
// }
// console.log('pregyp args:', nodePreGypArgs)

// For linux, the desktop installer needs the app icon at the root of the archive.
// electron-builder treats `assets/icon.png` as a build resource, so place a copy
// alongside the other `assets/linux` files (which get copied to the archive root).
if (platformInfo.platform === 'linux') {
	await fs.copy('./satellite/assets/icon.png', './satellite/assets/linux/icon.png')
}

// perform the electron build
await fs.remove('./electron-output')

// The glass icon (`icon-macos-glass.icon`) requires Xcode's actool to compose.
// When only the CommandLineTools are installed, fall back to a plain .icns
// generated from icon.png via sips/iconutil.
async function hasActool(): Promise<boolean> {
	try {
		const res = await $`xcrun actool --version`.nothrow().quiet()
		return res.exitCode === 0
	} catch {
		return false
	}
}

async function buildFallbackIcon(): Promise<string> {
	const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../satellite/assets/icon.png')
	const iconset = path.join(os.tmpdir(), `satellite-icon-${Date.now()}.iconset`)
	await fs.mkdir(iconset, { recursive: true })
	const sizes: Array<[number, string]> = [
		[16, 'icon_16x16.png'],
		[32, 'icon_16x16@2x.png'],
		[32, 'icon_32x32.png'],
		[64, 'icon_32x32@2x.png'],
		[128, 'icon_128x128.png'],
		[256, 'icon_128x128@2x.png'],
		[256, 'icon_256x256.png'],
		[512, 'icon_256x256@2x.png'],
		[512, 'icon_512x512.png'],
		[1024, 'icon_512x512@2x.png'],
	]
	for (const [size, name] of sizes) {
		await $`sips -z ${size} ${size} ${src} --out ${path.join(iconset, name)}`.nothrow().quiet()
	}
	const icns = path.join(os.tmpdir(), `satellite-icon-${Date.now()}.icns`)
	await $`iconutil -c icns ${iconset} -o ${icns}`
	return icns
}

let macIcon = 'icon-macos-glass.icon'
if (platformInfo.platform === 'mac' && !(await hasActool())) {
	console.log('Xcode/actool not available, using fallback .icns generated from icon.png')
	macIcon = await buildFallbackIcon()
}

const options: electronBuilder.Configuration = {
	afterSign: async (context) => {
		if (platformInfo.platform === 'mac' && !process.env.CSC_LINK) {
			await resignAdhoc(context.appOutDir)
		}
	},
	publish: [
		{
			provider: 'generic',
			publishAutoUpdate: false,
			url: 'https://api.bitfocus.io/v1/product/electron-updater/companion-satellite',
		},
	],
	productName: 'Companion Satellite',
	appId: 'remote.companion.bitfocus.no',
	npmRebuild: false,
	directories: {
		buildResources: 'assets/',
		output: '../electron-output/',
	},
	mac: {
		category: 'no.bitfocus.companion.remote',
		target: 'dmg',
		extendInfo: {
			LSBackgroundOnly: 1,
			LSUIElement: 1,
		},
		hardenedRuntime: true,
		gatekeeperAssess: false,
		entitlements: 'satellite/entitlements.mac.plist',
		entitlementsInherit: 'satellite/entitlements.mac.plist',
		icon: macIcon,
		identity: process.env.CSC_LINK ? undefined : null, // Disable signing when CSC_LINK is not set
	},
	dmg: {
		artifactName: 'companion-satellite-${arch}.dmg',
	},
	win: {
		target: 'nsis',
		verifyUpdateCodeSignature: false, // Enabling this would need publishedName to be set, not sure if that is possible
		signtoolOptions: {
			signingHashAlgorithms: ['sha256'],

			sign: async function sign(config, packager) {
				// The bitfocus/actions setup-windows-codesign step provides the signing script.
				// Without it this is an unsigned build.
				const script = process.env.BF_CODESIGN_SCRIPT
				if (!script) {
					return
				}

				if (!packager) throw new Error('Packager is required')

				const targetPath = config.path
				// Do not sign elevate file, because that prompts virus warning?
				if (targetPath.endsWith('elevate.exe')) {
					return
				}

				const vm = await packager.vm.value
				await vm.exec(
					'pwsh',
					[
						'-NoProfile',
						'-ExecutionPolicy',
						'Bypass',
						'-File',
						script,
						targetPath,
						'-Description',
						'Bitfocus Companion Satellite',
					],
					{
						timeout: 10 * 60 * 1000,
						env: process.env,
					},
				)
			},
		},
	},
	nsis: {
		createStartMenuShortcut: true,
		perMachine: true,
		oneClick: false,
		allowElevation: true,
		artifactName: 'companion-satellite-${arch}.exe',
		include: 'installer.nsh',
	},
	linux: {
		target: 'tar.gz',
		executableName: 'companion-satellite',
		artifactName: 'companion-satellite-${arch}.tar.gz',
		extraFiles: [
			{
				from: 'assets/linux',
				to: '.',
			},
		],
	},
	files: ['**/*', 'assets/*', '!.nvmrc', '!.node_version', '!docs', '!samples', '!src', '!tools', '!pi-image'],
	asarUnpack: ['**/node_modules/@napi-rs/**', '**/node_modules/@julusian/**', 'dist/surface-entrypoint.mjs'],
	extraResources: [
		{
			from: '../webui/dist',
			to: 'webui',
		},
		{
			from: builtinSurfaceCacheDir,
			to: 'modules',
		},
		{
			from: '../assets/nodejs-versions.json',
			to: 'assets/nodejs-versions.json',
		},
		{
			from: './assets/icon.png',
			to: 'assets/icon.png',
		},
		{
			from: './assets/fonts',
			to: 'assets/fonts',
		},
		...nodeVersions.entries().map(([name, runtimeDir]) => ({
			from: runtimeDir,
			to: `node-runtimes/${name}`,
		})),
	],
	electronFuses: {
		runAsNode: false,
		enableCookieEncryption: false,
		enableNodeOptionsEnvironmentVariable: false,
		enableNodeCliInspectArguments: false,
		enableEmbeddedAsarIntegrityValidation: true,
		onlyLoadAppFromAsar: true,
		loadBrowserProcessSpecificV8Snapshot: false,
		grantFileProtocolExtraPrivileges: true, // UI is being loaded from file://
	},
}

const satellitePkgJsonPath = new URL('../satellite/package.json', import.meta.url)
const satellitePkgJsonStr = await fs.readFile(satellitePkgJsonPath)

const satellitePkgJson = JSON.parse(satellitePkgJsonStr.toString())
satellitePkgJson.updateChannel = process.env.EB_UPDATE_CHANNEL
console.log('Injecting update channel: ' + satellitePkgJson.updateChannel)

if (process.env.BUILD_VERSION) satellitePkgJson.version = process.env.BUILD_VERSION

await fs.writeFile(satellitePkgJsonPath, JSON.stringify(satellitePkgJson))

try {
	// perform the electron build
	await electronBuilder.build({
		targets: electronBuilder.Platform.fromString(platformInfo.platform).createTarget(null, platformInfo.arch),
		config: options,
		projectDir: 'satellite',
	})
} finally {
	// undo the changes made
	await fs.writeFile(satellitePkgJsonPath, satellitePkgJsonStr)
}

// Unsigned (ad-hoc) macOS builds are not launchable as produced by electron-builder:
// the fuse-patched Electron binaries invalidate the ad-hoc signature, so the kernel
// kills the app on launch (SIGKILL, "Code Signature Invalid"). Re-sign the bundle
// ad-hoc in the afterSign hook (before the DMG is created). Note: intentionally
// WITHOUT `--options runtime` — with an ad-hoc signature that flag makes dyld reject
// the embedded Electron framework ("different Team IDs") on recent macOS versions.
async function resignAdhoc(appOutDir: string): Promise<void> {
	const appFile = (await fs.readdir(appOutDir)).find((f) => f.endsWith('.app'))
	if (!appFile) throw new Error(`No .app found in ${appOutDir}`)
	const appPath = path.join(appOutDir, appFile)
	console.log(`Re-signing ad-hoc: ${appPath}`)
	await $`xattr -rc ${appPath}` // strip FinderInfo/quarantine xattrs (e.g. from OneDrive sync) that break strict verification
	await $`codesign --force --deep --sign - ${appPath}`
	await $`codesign -vv --deep --strict ${appPath}`
}
