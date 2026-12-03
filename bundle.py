#!/usr/bin/env python3
"""
Module Bundler for Skelly Ultra
Combines all ES6 modules into a single file that works with file:// protocol
"""

import posixpath
import re
import sys
from datetime import datetime
from pathlib import Path

# The entry point; the bundle holds it and every module it imports, directly
# or through other modules
ENTRY = 'app-modular.js'

# The section title of each module in the bundle. The order of the modules
# comes from their imports (see bundle_order); this order only decides
# between modules that don't depend on each other.
MODULE_TITLES = {
    'js/constants.js': 'Constants and Configuration',
    'js/protocol.js': 'Protocol Utilities',
    'js/dom.js': 'DOM Helpers',
    'js/stored-settings.js': 'Stored Settings',
    'js/modal-stack.js': 'Modal Stack',
    'js/device-settings.js': 'Device Settings Commands',
    'js/movement.js': 'Movement',
    'js/eye-grid.js': 'Eye Grid',
    'js/light-controls.js': 'Light Controls',
    'js/state-manager.js': 'State Manager',
    'js/ble-manager.js': 'BLE Manager',
    'js/rest-proxy.js': 'REST Proxy Client',
    'js/connection-manager.js': 'Connection Manager',
    'js/upload.js': 'Upload',
    'js/file-manager.js': 'File Manager',
    'js/audio-converter.js': 'Audio Converter',
    'js/protocol-parser.js': 'Protocol Parser',
    'js/edit-modal.js': 'Edit Modal Manager',
    'js/elevenlabs.js': 'ElevenLabs TTS Client',
    'js/transfer-modal.js': 'Transfer Modal Manager',
    'js/connect-dialog.js': 'Connect Dialog',
    'js/live-controls.js': 'Live Controls',
    'js/file-table.js': 'File Table',
    'js/device-panel.js': 'Device Panel',
    ENTRY: 'Main Application',
}

# The module paths of a file's import statements (multi-line ones too):
# import { a } from "./x.js";  import "./y.js";
IMPORT_PATH = re.compile(
    r'^import\s+(?:[^\'"]*?\s+from\s+)?[\'"]([^\'"]+)[\'"]',
    re.MULTILINE | re.DOTALL,
)

class BundleError(Exception):
    """A module setup the bundle can't be built from"""

def imported_modules(filepath, code):
    """The modules a file imports, as paths like 'js/dom.js'"""
    folder = posixpath.dirname(filepath)
    return [
        posixpath.normpath(posixpath.join(folder, path))
        for path in IMPORT_PATH.findall(code)
    ]

def find_cycle(imports, placed):
    """An import cycle among the modules not in placed, as a path that ends
    where it starts. There is one when none of them has all its imports
    placed: following an unplaced import from each comes back around."""
    path = [next(f for f in imports if f not in placed)]
    while path.count(path[-1]) < 2:
        path.append(next(i for i in imports[path[-1]] if i not in placed))
    return path[path.index(path[-1]):]

def bundle_order(read):
    """The modules in the order the bundle needs them: every module after
    the ones it imports, the entry point last.

    read(filepath) returns a module's code. Among modules whose imports are
    all placed already, the one listed first in MODULE_TITLES goes next.
    Raises BundleError for an import cycle, a missing module, or a module
    without a title (or a title for a module nothing imports).
    """
    imports = {}
    pending = [ENTRY]
    while pending:
        filepath = pending.pop()
        if filepath in imports:
            continue
        try:
            code = read(filepath)
        except FileNotFoundError:
            raise BundleError(f'{filepath} not found') from None
        imports[filepath] = imported_modules(filepath, code)
        pending.extend(imports[filepath])

    untitled = sorted(set(imports) - set(MODULE_TITLES))
    if untitled:
        raise BundleError(
            f'No title for {", ".join(untitled)}: add it to MODULE_TITLES')
    unused = sorted(set(MODULE_TITLES) - set(imports))
    if unused:
        raise BundleError(
            f'{", ".join(unused)} not imported from {ENTRY}: '
            'remove it from MODULE_TITLES')

    order = []
    placed = set()
    listed = list(MODULE_TITLES)
    while len(order) < len(imports):
        ready = [f for f in listed
                 if f not in placed and all(i in placed for i in imports[f])]
        if not ready:
            cycle = find_cycle(imports, placed)
            raise BundleError(f'Import cycle: {" -> ".join(cycle)}')
        order.append(ready[0])
        placed.add(ready[0])
    return order

# A top-level declaration: function, class, const, let or var at column 0
TOP_LEVEL_NAME = re.compile(
    r'^(?:export\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)',
    re.MULTILINE,
)

def top_level_names(code):
    """Names a module declares at top level (exported or not)"""
    return TOP_LEVEL_NAME.findall(code)

def find_duplicate_names(sources):
    """Top-level names declared by more than one module.

    The bundle puts all modules in one scope, so two modules declaring the
    same name (even a private helper) would break it at runtime.
    Returns {name: [filepath, ...]} for every clash.
    """
    declared_in = {}
    for filepath, code in sources:
        for name in set(top_level_names(code)):
            declared_in.setdefault(name, []).append(filepath)
    return {name: files for name, files in declared_in.items() if len(files) > 1}

def strip_module_syntax(code):
    """Remove ES6 import/export statements"""
    # Remove export statements (export, export const, export class, export function, etc.)
    code = re.sub(r'^export\s+', '', code, flags=re.MULTILINE)
    
    # Remove import statements (including multi-line destructured imports)
    # This handles both single-line and multi-line import statements
    code = re.sub(r'^import\s+.*?from\s+[\'"].*?[\'"];?', '', code, flags=re.MULTILINE | re.DOTALL)
    
    # Also remove simple imports like: import './file.js';
    code = re.sub(r'^import\s+[\'"].*?[\'"];?', '', code, flags=re.MULTILINE)
    
    # Remove empty lines that were left behind
    code = re.sub(r'\n\s*\n\s*\n', '\n\n', code)
    
    return code.strip()

def normalize_bundle(text):
    """Normalize a bundle for comparison: LF line endings, no timestamp line"""
    text = text.replace('\r\n', '\n')
    return re.sub(r'^ \* Generated: .*$', ' * Generated: <timestamp>', text, flags=re.MULTILINE)

def read_file(filepath):
    """Read a file and return its contents"""
    with open(filepath, 'r', encoding='utf-8') as f:
        return f.read()

def main():
    check_only = '--check' in sys.argv[1:]
    print('🔧 Bundling ES6 modules...')
    
    try:
        order = bundle_order(read_file)
    except BundleError as e:
        print(f'  ❌ Error: {e}')
        return 1
    modules = [(filepath, MODULE_TITLES[filepath]) for filepath in order]
    
    # Read each module
    sources = [(filepath, read_file(filepath)) for filepath, _ in modules]

    # All modules share one scope in the bundle, so names must be unique
    duplicates = find_duplicate_names(sources)
    if duplicates:
        print('\n❌ Modules declare the same top-level name; the bundle would break:')
        for name, files in sorted(duplicates.items()):
            print(f'   {name}: {", ".join(files)}')
        print('   Rename the private ones, or export one and import it elsewhere.')
        return 1

    # Process each module
    bundled_code = []
    for (filepath, description), (_, code) in zip(modules, sources):
        print(f'  📦 Processing {filepath}...')
        stripped_code = strip_module_syntax(code)
        bundled_code.append(f'''
  // {'=' * 60}
  // {description} ({filepath})
  // {'=' * 60}
{stripped_code}
''')

    # Create the bundle with IIFE wrapper
    timestamp = datetime.now().isoformat()
    bundle = f'''/**
 * Skelly Ultra - Bundled Version
 * All modules combined into a single file for file:// protocol compatibility
 * 
 * Generated: {timestamp}
 * 
 * This is an automatically generated file.
 * To modify, edit the source modules in js/ and app-modular.js, 
 * then rebuild with: build-bundle.bat (or python3 bundle.py)
 * 
 * Source modules:
{chr(10).join(f' *   - {fp}' for fp, _ in modules)}
 */

(() => {{
  'use strict';
{''.join(bundled_code)}
}})();
'''
    
    output_file = 'app-bundled.js'

    # --check: compare with the committed bundle instead of writing it.
    # The Generated timestamp and line endings are ignored.
    if check_only:
        try:
            existing = read_file(output_file)
        except FileNotFoundError:
            existing = ''
        if normalize_bundle(existing) == normalize_bundle(bundle):
            print(f'\n✅ {output_file} is up to date.')
            return 0
        print(f'\n❌ {output_file} is out of date. Rebuild it with: python3 bundle.py')
        return 1

    # Write the bundled file
    with open(output_file, 'w', encoding='utf-8') as f:
        f.write(bundle)
    
    # Get file size
    size_kb = Path(output_file).stat().st_size / 1024
    
    print(f'\n✅ Bundle created successfully!')
    print(f'   Output: {output_file}')
    print(f'   Size: {size_kb:.1f} KB')
    
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:
        print(f'\n❌ Error: {e}')
        import traceback
        traceback.print_exc()
        sys.exit(1)
