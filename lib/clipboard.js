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
// taaki poora /chat JSON server ke 5,000,000 byte limit ke andar rahe.
// Ek saath 4 screenshot bhi attach ho sakte hain, isliye quality thodi
// kam rakhi hai — size kam, upload fast, vision model ko tokens kam.
export const MAX_IMAGE_BYTES = 1_200_000;
export const MAX_IMAGE_DIMENSION = 1280;
export const JPEG_QUALITY = 68;
// Ek message me zyada se zyada itne screenshot — 4 lagatar wale case ke
// liye kaafi se zyada hai, aur runaway queue / bada body rokta hai.
export const MAX_PENDING_SCREENSHOTS = 8;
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
    if (!parsed) return null;
    if (typeof parsed.error === 'string' && parsed.error) return { error: parsed.error };
    if (typeof parsed.path !== 'string' || !parsed.path) return null;
    return { path: parsed.path, bytes: Number(parsed.bytes) || 0 };
  } catch {
    return null;
  }
}

// Script ko try/catch me lapeto: fail ho to exception ka asli message
// JSON me print ho, taaki CLI seedha wajah dikha sake.
function wrapScript(lines) {
  return ['try {', ...lines, '} catch {', '  @{ error = $_.Exception.Message } | ConvertTo-Json -Compress', '}'].join('\n');
}

// PowerShell script: clipboard image lo, zaroorat ho to resize karo,
// JPEG me temp file me save karo, sirf JSON print karo.
function buildClipboardScript() {
  return wrapScript([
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
  ]);
}

// PowerShell script chalao jo temp JPEG bana ke JSON {path, bytes} print kare,
// phir usko padh ke { hash, dataUrl, bytes } do. Temp files delete ho jati hain.
async function runImageScript(script, tag) {
  const scriptPath = path.join(os.tmpdir(), `dhanda-${tag}-${process.pid}.ps1`);
  let imagePath = null;
  try {
    fs.writeFileSync(scriptPath, script, 'utf8');
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    ], { timeout: CLIPBOARD_TIMEOUT_MS, windowsHide: true });
    const found = parseClipboardOutput(stdout);
    if (found && found.error) return { error: found.error };
    if (!found) return { error: 'PowerShell ne koi image nahi di (stdout khaali tha)' };
    imagePath = found.path;
    const buffer = fs.readFileSync(found.path);
    if (buffer.length === 0) return { error: 'Screenshot file khaali bani (0 bytes)' };
    if (buffer.length > MAX_IMAGE_BYTES) return { error: `Screenshot bahut bada hai (${Math.round(buffer.length / 1024)} KB, limit ${Math.round(MAX_IMAGE_BYTES / 1024)} KB)` };
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    return { hash, dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`, bytes: buffer.length };
  } catch (e) {
    const detail = String(e.stderr || e.stdout || e.message || e).replace(/\r/g, '').trim().split('\n').map(l => l.trim()).filter(Boolean).slice(0, 4).join(' ');
    return { error: detail || 'PowerShell chal nahi paya' };
  } finally {
    try { fs.unlinkSync(scriptPath); } catch { /* temp script bachna normal nahi, par fatal nahi */ }
    if (imagePath) { try { fs.unlinkSync(imagePath); } catch { /* temp image bhi saaf karo */ } }
  }
}

// Clipboard me nayi image ho to uska data URL do, warna null.
// Kabhi throw mat karo — clipboard fail ho to chat normal chalni chahiye.
export async function readClipboardImage() {
  if (!isClipboardSupported()) return null;
  return runImageScript(buildClipboardScript(), 'clipboard');
}

// ---- /ss : pura screen ka screenshot, khud attach ----
// User /ss likhe to Dhanda khud full screen (saare monitors, VirtualScreen)
// capture karke pending queue me daal deta hai — Win+Shift+S ki zaroorat nahi.
// Resize/JPEG wahi hai jo clipboard flow me hai, taaki size limit me rahe.
export function isScreenshotSupported() {
  return process.platform === 'win32';
}

export function buildScreenshotScript() {
  return wrapScript([
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    'if ($bounds.Width -le 0 -or $bounds.Height -le 0) { $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds }',
    '$img = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)',
    '$g = [System.Drawing.Graphics]::FromImage($img)',
    '$g.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bounds.Size)',
    '$g.Dispose()',
    '$tmp = Join-Path $env:TEMP ("dhanda-shot-" + [Guid]::NewGuid().ToString("N") + ".jpg")',
    `$maxSide = ${MAX_IMAGE_DIMENSION}`,
    '$scale = [Math]::Min(1, [Math]::Min($maxSide / $img.Width, $maxSide / $img.Height))',
    '$out = $img',
    'if ($scale -lt 1) {',
    '  $nw = [int]($img.Width * $scale); $nh = [int]($img.Height * $scale)',
    '  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)',
    '  $g2 = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '  $g2.DrawImage($img, 0, 0, $nw, $nh); $g2.Dispose()',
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
  ]);
}

// Full screen capture karo — { hash, dataUrl, bytes } ya null (non-Windows/fail).
export async function captureFullScreenImage() {
  if (!isScreenshotSupported()) return null;
  return runImageScript(buildScreenshotScript(), 'screenshot');
}

// Queue me naya screenshot jodo — pure function, testable.
// Wahi image dobara nahi aati (hash match), queue cap se zyada nahi badhti.
// Return { queue, added, full } — queue nayi array hai, purani mutate nahi hoti.
export function enqueueScreenshot(queue, shot, max = MAX_PENDING_SCREENSHOTS) {
  const current = Array.isArray(queue) ? queue : [];
  if (!shot || !shot.hash) return { queue: current, added: false, full: current.length >= max };
  if (current.some((s) => s.hash === shot.hash)) return { queue: current, added: false, full: current.length >= max };
  if (current.length >= max) return { queue: current, added: false, full: true };
  return { queue: [...current, shot], added: true, full: false };
}

// User message ke liye OpenAI-compatible content banao (text + image).
// screenshot ek object bhi ho sakta hai (purana flow) ya array (lagatar
// kai screenshot) — dono chalega. Kai hon to har image se pehle uska
// number likha jata hai, taaki model order samjhe aur sabko ek saath
// dekh ke jawab de, koi screenshot chhoote nahi.
export function buildImageMessageContent(text, screenshot) {
  const shots = Array.isArray(screenshot) ? screenshot : [screenshot];
  const userText = String(text || (shots.length > 1
    ? 'In screenshots me kya dikh raha hai? Sabko ek saath dekh ke batao.'
    : 'Is screenshot me kya dikh raha hai? Iske baare me batao.'));
  if (shots.length <= 1) {
    return [
      { type: 'text', text: userText },
      { type: 'image_url', image_url: { url: shots[0].dataUrl } },
    ];
  }
  const content = [
    { type: 'text', text: `${userText}\n\n[${shots.length} screenshots attached below, in order. Answer based on all of them together.]` },
  ];
  shots.forEach((shot, i) => {
    content.push({ type: 'text', text: `Screenshot ${i + 1} of ${shots.length}:` });
    content.push({ type: 'image_url', image_url: { url: shot.dataUrl } });
  });
  return content;
}

// Image history me dobara mat bhejo — pehli baar use ho chuka hai, baad ke
// har turn me wahi image phir se bhejna token + body limit khayega.
// Text hissa rehta hai, image ki jagah sirf ek note rehta hai (count ke saath).
export function stripImagesFromMessages(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const textParts = msg.content.filter((part) => part.type === 'text').map((part) => part.text).join(' ');
    const imageCount = msg.content.filter((part) => part.type === 'image_url').length;
    const note = imageCount > 1
      ? `[${imageCount} screenshots were attached to this message — images not re-sent.]`
      : '[Screenshot was attached to this message — image not re-sent.]';
    return { ...msg, content: `${textParts}\n${note}` };
  });
}
