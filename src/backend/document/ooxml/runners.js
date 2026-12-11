// src/backend/document/ooxml/runners.js —— Office 外部工具调度（pandoc / pptx2md）与提取媒体收集
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { ToolError } from '../../../media/interface.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
  '.emf': 'image/x-emf',
  '.wmf': 'image/x-wmf',
};

export function mimeFromFilename(name) {
  const ext = path.extname(String(name ?? '')).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function resolveBinary(envKey, fallback) {
  const override = process.env[envKey];
  return override && override.trim() ? override.trim() : fallback;
}

/**
 * 执行外部 CLI 子进程，支持 stdin 写入、AbortSignal 与最大缓冲保护。
 */
export function runProcess(bin, args, {
  stdinText = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  maxBuffer = MAX_OUTPUT_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ToolError('CANCELLED', 'External tool execution was cancelled before starting.'));
      return;
    }

    const child = spawn(bin, args, {
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      fail(new ToolError('CANCELLED', `External tool "${bin}" was aborted.`));
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      fail(new ToolError('INTERNAL', `External tool "${bin}" timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        try { child.kill('SIGKILL'); } catch {}
        fail(new ToolError('INTERNAL', `External tool "${bin}" stdout exceeded ${maxBuffer} bytes.`));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 256 * 1024) stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      const wrapped = new Error(err.message);
      wrapped.code = err.code;
      fail(wrapped);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }
  });
}

function pandocNotFoundError() {
  return new ToolError(
    'TOOL_NOT_FOUND',
    'pandoc binary was not found on PATH.',
    'Install pandoc (for example `brew install pandoc` or `apt install pandoc`) or set MMGREP_PANDOC_PATH.',
  );
}

function pptx2mdNotFoundError() {
  return new ToolError(
    'TOOL_NOT_FOUND',
    'pptx2md (or uvx) binary was not found on PATH.',
    'Install pptx2md (for example `pipx install pptx2md` or `uv tool install pptx2md`) or set MMGREP_PPTX2MD_PATH.',
  );
}

/**
 * 调用 `pandoc -f docx -t json --extract-media=<mediaDir> <filePath>`，返回解析后的 Pandoc AST。
 */
export async function runPandocAst(filePath, { mediaDir, signal } = {}) {
  const bin = resolveBinary('MMGREP_PANDOC_PATH', 'pandoc');
  let res;
  try {
    res = await runProcess(bin, [
      '-f', 'docx',
      '-t', 'json',
      `--extract-media=${mediaDir}`,
      filePath,
    ], { signal });
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err?.code === 'ENOENT') throw pandocNotFoundError();
    throw new ToolError('INTERNAL', `Failed to launch pandoc for "${filePath}": ${err?.message ?? err}`);
  }

  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit code ${res.code}`;
    const isContainerErr = /couldn't unpack|zip|corrupt|not enough bytes|xml/i.test(detail);
    throw new ToolError(
      isContainerErr ? 'INVALID_MEDIA' : 'INTERNAL',
      `pandoc failed to read "${filePath}": ${detail}`,
    );
  }

  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new ToolError('INTERNAL', `pandoc returned invalid JSON AST for "${filePath}": ${err.message}`);
  }
}

/**
 * 将 Pandoc AST 渲染为 GFM Markdown（无自动折行）。
 */
export async function renderPandocGfm(astDoc, { signal } = {}) {
  const bin = resolveBinary('MMGREP_PANDOC_PATH', 'pandoc');
  let res;
  try {
    res = await runProcess(bin, ['-f', 'json', '-t', 'gfm', '--wrap=none'], {
      stdinText: JSON.stringify(astDoc),
      signal,
    });
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err?.code === 'ENOENT') throw pandocNotFoundError();
    throw new ToolError('INTERNAL', `Failed to launch pandoc GFM writer: ${err?.message ?? err}`);
  }

  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit code ${res.code}`;
    throw new ToolError('INTERNAL', `pandoc GFM writer failed: ${detail}`);
  }
  return res.stdout;
}

/**
 * 调用 `pptx2md`（找不到时回退到 `uvx --from pptx2md pptx2md`）生成 JSON AST 并读取。
 */
export async function runPptx2mdAst(filePath, { jsonPath, mediaDir, signal } = {}) {
  const override = process.env.MMGREP_PPTX2MD_PATH?.trim();
  const baseArgs = [
    filePath,
    '-o', jsonPath,
    '-i', mediaDir,
    '--min-block-size', '0',
  ];

  let res;
  if (override) {
    try {
      res = await runProcess(override, baseArgs, { signal });
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (err?.code === 'ENOENT') throw pptx2mdNotFoundError();
      throw new ToolError('INTERNAL', `Failed to launch pptx2md for "${filePath}": ${err?.message ?? err}`);
    }
  } else {
    let triedDirect = false;
    try {
      res = await runProcess('pptx2md', baseArgs, { signal });
      triedDirect = true;
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new ToolError('INTERNAL', `Failed to launch pptx2md for "${filePath}": ${err?.message ?? err}`);
      }
    }

    if (!triedDirect) {
      const uvxBin = resolveBinary('MMGREP_UVX_PATH', 'uvx');
      try {
        res = await runProcess(uvxBin, ['--from', 'pptx2md', 'pptx2md', ...baseArgs], { signal });
      } catch (err) {
        if (err instanceof ToolError) throw err;
        if (err?.code === 'ENOENT') throw pptx2mdNotFoundError();
        throw new ToolError('INTERNAL', `Failed to launch uvx pptx2md for "${filePath}": ${err?.message ?? err}`);
      }
    }
  }

  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`;
    const isContainerErr = /BadZipFile|PackageNotFoundError|not a zip|corrupt/i.test(detail);
    throw new ToolError(
      isContainerErr ? 'INVALID_MEDIA' : 'INTERNAL',
      `pptx2md failed to read "${filePath}": ${detail}`,
    );
  }

  try {
    const raw = await readFile(jsonPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    throw new ToolError('INTERNAL', `pptx2md did not produce readable JSON AST for "${filePath}": ${err.message}`);
  }
}

/**
 * 递归收集外部工具提取出来的图片，归一化到 `media/<rel>`。
 *
 * @returns {Promise<Array<{ absPath:string, relPath:string, buffer:Buffer, mimeType:string, bytes:number }>>}
 */
export async function collectMediaFiles(rootDir) {
  const out = [];
  const usedNames = new Set();

  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs);
      } else if (ent.isFile()) {
        const buffer = await readFile(abs);
        let name = ent.name;
        if (usedNames.has(name)) {
          const ext = path.extname(name);
          const stem = name.slice(0, name.length - ext.length);
          let n = 2;
          while (usedNames.has(`${stem}-${n}${ext}`)) n += 1;
          name = `${stem}-${n}${ext}`;
        }
        usedNames.add(name);
        out.push({
          absPath: abs,
          relPath: `media/${name}`,
          buffer,
          mimeType: mimeFromFilename(name),
          bytes: buffer.length,
        });
      }
    }
  }

  await walk(rootDir);
  return out;
}

/** 轻量检测外部工具是否可用（用于测试门控）。 */
export async function isExternalToolAvailable(kind) {
  if (kind === 'pandoc') {
    const bin = resolveBinary('MMGREP_PANDOC_PATH', 'pandoc');
    try {
      const res = await runProcess(bin, ['--version'], { timeoutMs: 5000 });
      return res.code === 0;
    } catch {
      return false;
    }
  }
  if (kind === 'pptx2md') {
    const override = process.env.MMGREP_PPTX2MD_PATH?.trim();
    if (override) {
      try {
        const res = await runProcess(override, ['--help'], { timeoutMs: 5000 });
        return res.code === 0;
      } catch {
        return false;
      }
    }
    try {
      const res = await runProcess('pptx2md', ['--help'], { timeoutMs: 5000 });
      if (res.code === 0) return true;
    } catch {}
    const uvxBin = resolveBinary('MMGREP_UVX_PATH', 'uvx');
    try {
      const res = await runProcess(uvxBin, ['--from', 'pptx2md', 'pptx2md', '--help'], { timeoutMs: 15_000 });
      return res.code === 0;
    } catch {
      return false;
    }
  }
  return false;
}
