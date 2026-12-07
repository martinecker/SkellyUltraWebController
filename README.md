# Skelly Ultra Web Controller

A modern web-based Bluetooth controller for Home Depot's 6.5 ft Ultra Skelly and 12 ft Skelly animatronic skeletons and 7 ft Lethal Lily animatronic witch, with untested support for the 6.5 ft Ultra Santa. Control lights, sounds, animations, and file management directly from your browser using Web Bluetooth API.

A live version of this project is hosted here https://martinecker.github.io/SkellyUltraWebController/

![Skelly Ultra Web Controller](screenshot.jpg)

There is a companion project that provides a Home Assistant integration here https://github.com/martinecker/SkellyUltra

This project also has a [REST Server](https://github.com/martinecker/SkellyUltra/tree/main/custom_components/skelly_ultra/skelly_ultra_srv) that can act as a BLE proxy, see [REST Proxy Connection](#rest-proxy-connection).

## ✨ Features

### 🎵 Audio File Management

- **Upload Audio Files**: Send MP3 and other audio files directly to your animatronic via Bluetooth
- **Automatic Conversion**: Built-in audio conversion to optimize files for the device (mono MP3 at 32 kbps, like the phone app's uploads)
- **File List Management**: View, play, pause, and delete files stored on the device
- **Storage Monitoring**: Check available storage capacity in real-time
- **Edit File Metadata**: Modify file properties including lights, animations, and eye icons

### 💡 Lighting Control

- **Per-Light Control**: Every light the animatronic has:
  - Ultra Skelly: head and torso lights
  - 12ft Skelly: torso light
  - Lethal Lily: lantern
  - Ultra Santa: lantern
- **RGB Color Picker**: Choose any color for each light independently
- **Brightness Control**: Adjust brightness from 0-255 for each light
- **Effect Modes**: 
  - Ultra Skelly and 12ft Skelly: Static, Strobe, Pulsing
  - Lethal Lily: Flickering, Pulsing, Chasing
  - Ultra Santa: Static, Sparkle, Pulsing
- **Color Cycling**: Enable rainbow color cycling mode
- **Effect Speed**: Fine-tune strobe and pulsing speeds (0 slowest to 10 fastest, like the official app)

### 🎭 Appearance & Animation

- **Eye Icons**: Choose from multiple eye designs to display on the Ultra Skelly and 12ft Skelly (not available for Lethal Lily or Ultra Santa)
- **Movement Control**: Enable/disable movement animations for:
  - Ultra Skelly:
    - Head movements
    - Arm movements
    - Torso movements
  - 12ft Skelly:
    - Head movements only
  - Lethal Lily:
    - Head movements
    - Wrist movements
    - Elbow movements
    - Eye movements
  - Ultra Santa:
    - Eye, head, torso and arm movements
  - All movements (combined control)

### 🎮 Live Mode Controls

- **Classic Bluetooth Audio**: Enable live mode to stream audio from your phone via Bluetooth
- **Real-time Adjustments**: Change lights, colors, effects, and animations on-the-fly
- **Volume Control**: Adjust playback volume (0-100)
- **Quick Eye Selection**: Fast access to eye icon switching during live mode
- **Device Status**: Monitor connection state and device parameters

### 📡 Device Management

- **Web Bluetooth Connection**: No drivers or apps required—connect directly from Chrome, Edge, or compatible browsers
- **Device Information**: View firmware version, Bluetooth name, and device parameters
- **Query Commands**: Access advanced device queries for troubleshooting
- **Format**: Erase the uploaded files (after a confirmation). Afterwards the device is in show mode: hold its mode button for 7–10 seconds to leave it
- **Connection Status**: Visual indicators for connection state and signal strength

### 🔧 Advanced Features

- **Raw Command Mode**: Send custom protocol commands for advanced users
- **Detailed Logging**: View all Bluetooth communication (TX/RX) in real-time
- **Progress Tracking**: Monitor file transfer progress with visual indicators
- **File Edit Dialog**: Comprehensive file editing interface

## 🌐 Browser Compatibility

This controller supports two connection modes:

### Direct BLE Connection (Web Bluetooth)

Requires a browser with Web Bluetooth API support:

- ✅ Chrome/Chromium (desktop and Android mobile)
- ✅ Microsoft Edge
- ✅ Opera
- ✅ Bluefy (iPhone mobile, see <https://apps.apple.com/us/app/bluefy-web-ble-browser/id1492822055>)
- ❌ Firefox (Web Bluetooth not supported)
- ❌ Safari (Web Bluetooth not supported)

### REST Proxy Connection

Use the [Skelly Ultra REST Server](https://github.com/martinecker/SkellyUltra/tree/main/custom_components/skelly_ultra/skelly_ultra_srv) as a BLE proxy to:

- **Use Any Browser**: Works with Firefox, Safari, or any browser without Web Bluetooth support
- **Improve Range**: Run the server on a machine close to the animatronic for better Bluetooth connectivity, while controlling from any device on your network
- **Remote Control**: Access your animatronic from anywhere on your local network or over the internet

## 🚀 Getting Started

### Using Direct BLE Connection

1. **Open the Controller**: Load `index.html` in a compatible browser
2. **Accept the Warning**: Read and accept the risk acknowledgment
3. **Connect Your Device**: Click "Connect", select "Direct BLE", and choose your animatronic from the Bluetooth device list
4. **Start Controlling**: Upload files, adjust lights, and control your animatronic!

### Using REST Proxy Connection

1. **Start the REST Server**: Install and run the [Skelly Ultra REST Server](https://github.com/martinecker/SkellyUltra/tree/main/custom_components/skelly_ultra/skelly_ultra_srv) on a machine with Bluetooth
2. **Open the Controller**: Load `index.html` in any browser
3. **Accept the Warning**: Read and accept the risk acknowledgment
4. **Connect via Proxy**: Click "Connect", select "REST Server Proxy", enter the server URL (e.g., `http://localhost:8765` or `http://192.168.1.100:8765`), and select your device
5. **Start Controlling**: Upload files, adjust lights, and control your animatronic!

## ⚠️ Important Notes

- **Keep Browser Tab Active**: File transfers require the browser tab to remain in focus
- **Stable Power**: Ensure your animatronic remains powered on during file transfers
- **Transfer Speed**: Large files may take several minutes to upload and process

## 🛠️ Technical Details

### Architecture

- **Modular JavaScript**: ES6 modules for clean code organization
- **State Management**: Centralized state management for device status and UI updates
- **Protocol Parser**: Custom protocol implementation for BLE animatronic communication
- **Audio Processing**: Client-side MP3 encoding using LameJS library

### Key Modules

- `audio-converter.js`: Converts audio files to the device's MP3 format
- `ble-manager.js`: Handles all Bluetooth Low Energy communication
- `connection-manager.js`: Abstracts away direct BLE or REST server BLE proxy connections
- `constants.js`: Commonly used constants for BLE protocol commands and responses and others
- `edit-modal.js`: File editing interface logic
- `eye-grid.js`: The eye icon pickers
- `file-manager.js`: Manages the device's file list, play order, uploads and deletes
- `light-controls.js`: The light controls and scene picker, for live mode and the edit dialog
- `movement.js`: Movement bits and the movement icon grids
- `protocol-parser.js`: Protocol parsing and command building
- `rest-proxy.js`: Handles communication with the REST server used as BLE proxy
- `state-manager.js`: Centralized application state
- `stored-settings.js`: Settings kept in the browser across page loads
- `transfer-modal.js`: File transfer and TTS interface logic
- `upload.js`: The upload protocol, with lost-chunk handling and retries

## 🧑‍💻 Development

The app itself needs no build step or packages; npm only brings the dev tools. With Node.js and Python 3 installed:

```sh
npm ci              # install the dev tools (Biome)
npm test            # run the unit tests in tests/
npm run check       # lint and format check (Biome)
python3 bundle.py   # rebuild app-bundled.js after changing js/ or app-modular.js
```

`index.html` loads `app-bundled.js`, so rebuild it after every source change. `python3 bundle.py --check` only says whether it is up to date. GitHub CI runs all three checks on pushes to `main` and on pull requests: Biome, the unit tests, and the bundle check.

## 🔐 Safety

This tool communicates directly with your device's Bluetooth interface. While tested, there is **no guarantee** against potential device issues. Always:

- Avoid power interruptions during transfers
- Keep backups of important files
- Proceed at your own risk

---

**Note**: This is an unofficial community tool and is not affiliated with or endorsed by the manufacturer of Ultra Skelly/12ft Skelly/Lethal Lily/Ultra Santa.
