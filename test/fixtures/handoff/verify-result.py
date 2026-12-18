#!/usr/bin/env python3
"""Independent Python acceptance for the neutral fixture; no tracker lookup."""
import argparse
import hashlib
import json
from datetime import datetime
from pathlib import Path
import sys


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--result', required=True, type=Path)
    parser.add_argument('--manifest', required=True, type=Path)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding='utf-8'))
    result_bytes = args.result.read_bytes()
    result = json.loads(result_bytes)
    expected_files = [
        {'name': f'f{i:03d}.bin', 'bytes': 4096, 'fill_byte': i}
        for i in range(32)
    ]
    oracle = hashlib.sha256()
    for i in range(32):
        oracle.update(bytes([i]) * 4096)
    expected_digest = oracle.hexdigest()
    require(manifest.get('schema') == 'neutral-fixture/v1', 'manifest_schema')
    require(manifest.get('files') == expected_files, 'manifest_files')
    require(manifest.get('total_files') == 32, 'manifest_count')
    require(manifest.get('total_bytes') == 131072, 'manifest_bytes')
    require(manifest.get('chunk_bytes') == 256, 'manifest_chunks')
    require(manifest.get('expected_sha256') == expected_digest, 'manifest_digest')
    input_root = args.manifest.parent / 'input'
    require(sorted(p.name for p in input_root.iterdir()) == [f['name'] for f in expected_files], 'input_inventory')
    actual = hashlib.sha256()
    for item in expected_files:
        source = input_root / item['name']
        require(source.is_file() and not source.is_symlink(), 'input_type')
        data = source.read_bytes()
        require(data == bytes([item['fill_byte']]) * item['bytes'], 'input_contents')
        actual.update(data)
    require(actual.hexdigest() == expected_digest, 'input_digest')
    require(result.get('schema') == 'neutral-fixture-result/v1', 'result_schema')
    require(result.get('status') == 'completed' and result.get('exit_code') == 0, 'result_outcome')
    require(result.get('files') == 32 and result.get('bytes') == 131072, 'result_counts')
    require(result.get('blocks') == 512, 'result_blocks')
    require(result.get('sha256') == expected_digest, 'result_digest')
    require(type(result.get('pid')) is int and result['pid'] > 0, 'result_pid')
    require(type(result.get('delay_ms')) is int and 0 <= result['delay_ms'] <= 60000, 'result_delay')
    started = datetime.fromisoformat(result['started_at'].replace('Z', '+00:00'))
    finished = datetime.fromisoformat(result['finished_at'].replace('Z', '+00:00'))
    require(started.tzinfo is not None and finished.tzinfo is not None, 'result_time_zone')
    require(finished >= started, 'result_time_order')
    digest_bytes = (args.result.parent / 'digest.txt').read_bytes()
    require(digest_bytes == (expected_digest + '\n').encode('ascii'), 'digest_contents')
    digest_file_sha256 = hashlib.sha256(digest_bytes).hexdigest()
    require(digest_file_sha256 == '3eb4d1014a47fb3b810bd2555988dadae69d2d4c6c71a4c68b5c00453d264ebb', 'digest_file_hash')
    print(json.dumps({
        'status': 'accepted_fixture_artifact',
        'files': 32,
        'bytes': 131072,
        'sha256': expected_digest,
        'result_file_sha256': hashlib.sha256(result_bytes).hexdigest(),
        'delay_ms': result['delay_ms'],
        'digest_file_sha256': digest_file_sha256,
        'digest_bytes': len(digest_bytes),
        'scope': 'artifact_only; no claim about operation handoff or start count',
    }, separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        # A compact result; local caller already knows paths supplied as arguments.
        print(json.dumps({'status': 'rejected', 'reason': str(error)}, separators=(',', ':')))
        sys.exit(1)
