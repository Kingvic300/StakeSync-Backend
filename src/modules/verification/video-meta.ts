/** Seconds between 1904-01-01 (the QuickTime/MP4 epoch) and 1970-01-01. */
const MP4_EPOCH = 2_082_844_800;

/**
 * When an MP4 or MOV clip was recorded, from its movie header ("mvhd" box). Phones write it in
 * UTC. WebM clips (browser recordings) have no such date, so this returns null for them, and for
 * anything it can't read.
 */
export function videoRecordedAt(buf: Buffer): Date | null {
  // The header sits in the "moov" box, near the start or the end of the file.
  const at = buf.indexOf('mvhd');
  if (at < 4 || at + 12 > buf.length) return null;
  const version = buf[at + 4];
  let secs: number;
  if (version === 1) {
    if (at + 16 > buf.length) return null;
    secs = Number(buf.readBigUInt64BE(at + 8));
  } else if (version === 0) {
    secs = buf.readUInt32BE(at + 8);
  } else {
    return null;
  }
  // 0 means "not set"; anything before 2000 is a camera with no clock.
  if (!secs || secs - MP4_EPOCH < 946_684_800) return null;
  return new Date((secs - MP4_EPOCH) * 1000);
}

/** Recognise a clip by its first bytes rather than trusting the browser's content type. */
export function videoType(buf: Buffer): 'video/mp4' | 'video/quicktime' | 'video/webm' | null {
  if (buf.length < 12) return null;
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (buf.toString('latin1', 4, 8) === 'ftyp') return buf.toString('latin1', 8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  return null;
}
