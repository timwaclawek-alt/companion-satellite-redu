#!/usr/bin/env bash
set -e

if [ ! "$BASH_VERSION" ] ; then
    echo "You must use bash to run this script. If running this script from curl, make sure the final word is 'bash'" 1>&2
    exit 1
fi

CURRENT_ARCH=$(dpkg --print-architecture)
if [[ "$CURRENT_ARCH" != "x64" && "$CURRENT_ARCH" != "amd64" && "$CURRENT_ARCH" != "arm64" ]]; then
    echo "$CURRENT_ARCH is not a supported cpu architecture for running Companion Satellite."
    echo "If you are running on an arm device (such as a Raspberry Pi), make sure to use an arm64 image."
    exit 1
fi

echo "This will attempt to install Companion Satellite as a system service on this device."
echo "It is designed to be run on headless servers, but can be used on desktop machines if you are happy to not have the tray icon."
echo "A user called 'satellite' will be created to run the service, and various scripts will be installed to manage the service"

if [ $(/usr/bin/id -u) -ne 0 ]; then
    echo "Must be run as root"
    exit 1
fi

# Install a specific stable build. It is advised to not use this, as attempting to install a build that doesn't
# exist can leave your system in a broken state that needs fixing manually
SATELLITE_BUILD="${SATELLITE_BUILD:-stable}"
# Development only: Allow building using a testing branch of this updater
SATELLITE_BRANCH="${SATELLITE_BRANCH:-main}"
# Repository to clone the source from (defaults to upstream)
SATELLITE_REPO="${SATELLITE_REPO:-https://github.com/bitfocus/companion-satellite.git}"
# Set SATELLITE_BUILD=source to compile the satellite from the cloned source
# instead of downloading a published build (required for fork branches)

# install some dependencies
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -yq git zip unzip curl libusb-1.0-0-dev libudev-dev cmake libfontconfig1 nano adduser wget
apt-get clean

# add a system user
id -u satellite &>/dev/null || adduser --disabled-password satellite --gecos ""

# install fnm to manage node version
# we do this to /opt/fnm, so that the satellite user can use the same installation
export FNM_DIR=/opt/fnm
echo "export FNM_DIR=/opt/fnm" >> /root/.bashrc
curl -fsSL https://fnm.vercel.app/install | bash -s -- --install-dir /opt/fnm &>/dev/null
export PATH=/opt/fnm:$PATH
eval "`fnm env --shell bash`"

BUILD_BRANCH=beta
if [ "$SATELLITE_BRANCH" == "stable" ]; then
    BUILD_BRANCH=stable
    SATELLITE_BRANCH=main
elif [ "$SATELLITE_BUILD" == "stable" ]; then
    BUILD_BRANCH=stable
    SATELLITE_BUILD=""
fi

# clone the repository
rm -R /usr/local/src/companion-satellite &>/dev/null || true
git clone "$SATELLITE_REPO" -b $SATELLITE_BRANCH /usr/local/src/companion-satellite
cd /usr/local/src/companion-satellite

# configure git for future updates
git config --global pull.rebase false

if [ "$SATELLITE_BUILD" == "source" ]; then
    # Build the satellite from source (for forks/branches without a published build)
    echo "Building Companion Satellite from source ($SATELLITE_REPO branch $SATELLITE_BRANCH)"
    export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    fnm use --install-if-missing
    fnm default $(fnm current)
    eval "`fnm env --shell bash`"
    corepack enable
    yarn install
    yarn build:ts
    yarn workspace webui build

    # fetch the node runtimes and builtin surface modules, like the electron build does
    cat > /tmp/fetch-runtime-deps.mts <<'EOF'
		import { cp, mkdir } from 'fs/promises'
		import { fetchBuiltinSurfaceModules } from '/usr/local/src/companion-satellite/tools/fetch_builtin_modules.mts'
		import { fetchNodejs, platformInfoFromStrings } from '/usr/local/src/companion-satellite/tools/fetch_nodejs.mts'

		const modulesDir = await fetchBuiltinSurfaceModules()
		await mkdir('/opt/companion-satellite/modules', { recursive: true })
		await cp(modulesDir, '/opt/companion-satellite/modules', { recursive: true })

		const runtimes = await fetchNodejs(platformInfoFromStrings('linux', 'arm64'))
		for (const [name, runtimeDir] of runtimes.entries()) {
			await mkdir(`/opt/companion-satellite/node-runtimes/${name}`, { recursive: true })
			await cp(runtimeDir, `/opt/companion-satellite/node-runtimes/${name}`, { recursive: true })
		}
		console.log('fetched modules and node runtimes:', [...runtimes.keys()])
EOF
    npx tsx /tmp/fetch-runtime-deps.mts

    # assemble the runtime layout expected by satellite.service
    rm -R -f /opt/companion-satellite/satellite /opt/companion-satellite/webui
    mkdir -p /opt/companion-satellite/webui
    cp -r satellite /opt/companion-satellite/satellite
    cp -r node_modules /opt/companion-satellite/node_modules
    cp -r webui/dist /opt/companion-satellite/webui/dist
    cp -r satellite/assets /opt/companion-satellite/assets
    echo "source-build-$SATELLITE_BRANCH" > /opt/companion-satellite/BUILD

    # free space in the image: drop the build-time node_modules from the source clone
    rm -R -f node_modules webui/node_modules satellite/node_modules .yarn/cache 2>/dev/null || true

    # system setup, same as update.sh does for published builds
    if [ -d "/etc/udev/rules.d/" ]; then
        cp satellite/assets/linux/50-satellite.rules /etc/udev/rules.d/
        udevadm control --reload-rules || true
    fi
    cp pi-image/satellite.service /etc/systemd/system
    if [ -f /boot/satellite-config ]; then
        if ! grep -q REST_PORT /boot/satellite-config; then
            echo "
# Port for the REST server (0 to disable)
REST_PORT=9999" >> /boot/satellite-config
        fi
        chmod 666 /boot/satellite-config
    fi
    systemctl daemon-reload
    ln -s -f /usr/local/src/companion-satellite/pi-image/satellite-license /usr/local/bin/satellite-license
    ln -s -f /usr/local/src/companion-satellite/pi-image/satellite-help /usr/local/bin/satellite-help
    ln -s -f /usr/local/src/companion-satellite/pi-image/satellite-update /usr/local/sbin/satellite-update
    ln -s -f /usr/local/src/companion-satellite/pi-image/satellite-edit-config /usr/local/sbin/satellite-edit-config
    ln -s -f /usr/local/src/companion-satellite/pi-image/motd /etc/motd
else
    # run the update script (downloads a published build)
    ./pi-image/update.sh "$BUILD_BRANCH" "$SATELLITE_BUILD"
fi

# enable start on boot
systemctl enable satellite

# copy config file into place
cp ./pi-image/satellite-config /boot/satellite-config

# add the fnm node to this users path
# TODO - verify permissions
echo "export PATH=/opt/fnm/aliases/default/bin:\$PATH" >> /home/satellite/.bashrc

# check that a build of satellite was installed
if [ ! -d "/opt/companion-satellite" ] 
then
    echo "No Companion Satellite build was installed!\nIt should be possible to recover from this with \"sudo satellite-update\"" 
    exit 9999 # die with error code 9999
fi

echo "Companion Satellite is installed!"
echo "You can edit a subset of the configuration at \"/boot/satellite-config\" then can start it with \"sudo systemctl start satellite\" or \"sudo satellite-update\""
echo "A http server will be started on port 9999 which gives access to the full configuration"

