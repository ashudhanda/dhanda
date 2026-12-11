// Clipboard screenshot detect — Windows-first, zero dependency.
//
// User Win+Shift+S dabake screenshot copy karta hai, Dhanda usko khud
// detect karta hai. Koi file path nahi, koi command nahi.
// Windows par PowerShell Get-Clipboard -Format Image use hota hai aur
// .NET System.Drawing se image ko 1280px / JPEG q72 tak shrink kiya
// jata hai, taaki request server ke 2,000,000 byte body limit ke andar
// rahe. Non-Windows par ye module kabhi crash nahi karta — sirf null
// deta hai, kyunki wahan clipboard image ka koi standard tareeka nahi.
//
// Flow: readClipboardImage() -> { hash, dataUrl } ya null.
// Hash se pata chalta hai image nayi hai ya wahi purani (dobara attach
// karne se bachne ke liye). Temp files padhne ke baad delete ho jati hain.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

// Base64 ke baad size ~33% badhta hai, isliye file ko isse chhota rakho
// taaki poora /chat JSON 2,000,000 bytes ke andar rahe.
export const MAX_IMAGE_BYTES = 1_200_000;
export const MAX_IMAGE_DIMENSION = 1280;
export const JPEG_QUALITY = 72;
const CLIPBOARD_TIMEOUT_MS = 15_000;

export function isClipboardSupported() {
  if (process.env.DHANDA_NO_CLIPBOARD === '1') return false;
  return process.platform === 'win32';
}

export function isNewClipboardImage(hash, lastHash) {
  return Boolean(hash) && hash !== lastHash;
}

// PowerShell ka JSON output parse karo — testable pure function.
export function parseClipboardOutput(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || '').trim());
    if (!parsed || typeof parsed.path !== 'string' || !parsed.path) return null;
    return { path: parsed.path, bytes: Number(parsed.bytes) || 0 };
  } catch {
    return null;
  }
}

// PowerShell script: clipboard image lo, zaroorat ho to resize karo,
// JPEG me temp file me save karo, sirf JSON print karo.
function buildClipboardScript() {
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Drawing',
    '$img = Get-Clipboard -Format Image',
    'if ($null -eq $img) { exit 0 }',
    '$tmp = Join-Path $env:TEMP ("dhanda-shot-" + [Guid]::NewGuid().ToString("N") + ".jpg")',
    `$maxSide = ${MAX_IMAGE_DIMENSION}`,
    '$scale = [Math]::Min(1, [Math]::Min($maxSide / $img.Width, $maxSide / $img.Height))',
    '$out = $img',
    'if ($scale -lt 1) {',
    '  $nw = [int]($img.Width * $scale); $nh = [int]($img.Height * $scale)',
    '  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)',
    '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '  $g.DrawImage($img, 0, 0, $nw, $nh); $g.Dispose()',
    '  $out = $bmp',
    '}',
    '$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }',
    '$params = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    `$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, ${JPEG_QUALITY})`,
    '$out.Save($tmp, $enc, $params)',
    'if ($out -ne $img) { $out.Dispose() }',
    '$img.Dispose()',
    '$bytes = (Get-Item $tmp).Length',
    '@{ path = $tmp; bytes = $bytes } | ConvertTo-Json -Compress',
  ].join('\n');
}

// Clipboard me nayi image ho to uska data URL do, warna null.
// Kabhi throw mat karo — clipboard fail ho to chat normal chalni chahiye.
export async function readClipboardImage() {
  if (!isClipboardSupported()) return null;
  const scriptPath = path.join(os.tmpdir(), `dhanda-clipboard-${process.pid}.ps1`);
  try {
    fs.writeFileSync(scriptPath, buildClipboardScript(), 'utf8');
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    ], { timeout: CLIPBOARD_TIMEOUT_MS, windowsHide: true });
    const found = parseClipboardOutput(stdout);
    if (!found) return null;
    const buffer = fs.readFileSync(found.path);
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    return { hash, dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`, bytes: buffer.length };
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(scriptPath); } catch { /* temp script bachna normal nahi, par fatal nahi */ }
  }
}

// User message ke liye OpenAI-compatible content banao (text + image).
export function buildImageMessageContent(text, screenshot) {
  return [
    { type: 'text', text: String(text || 'Is screenshot me kya dikh raha hai? Iske baare me batao.') },
    { type: 'image_url', image_url: { url: screenshot.dataUrl } },
  ];
}

// Image history me dobara mat bhejo — pehli baar use ho chuka hai, baad ke
// har turn me wahi image phir se bhejna token + 2 MB limit khayega.
// Text hissa rehta hai, image ki jagah sirf ek note rehta hai.
export function stripImagesFromMessages(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const textParts = msg.content.filter((part) => part.type === 'text').map((part) => part.text).join(' ');
    return { ...msg, content: `${textParts}\n[Screenshot was attached to this message — image not re-sent.]` };
  });
}
