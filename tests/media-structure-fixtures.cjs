function atom(type, ...parts) {
  const payload = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, payload]);
}

function mp4Fixture(metadata = Buffer.alloc(0)) {
  const track = Buffer.alloc(84);
  track.writeUInt32BE(65536, 76);
  track.writeUInt32BE(65536, 80);
  const video = Buffer.alloc(24);
  video.write('vide', 8);
  return Buffer.concat([
    atom('ftyp', Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isom')),
    atom('moov', atom('mvhd', Buffer.alloc(100)), atom('trak', atom('tkhd', track), atom('mdia', atom('hdlr', video))),
      ...(metadata.length ? [atom('udta', metadata)] : [])),
    atom('mdat', Buffer.from('synthetic-media-bytes'))
  ]);
}

const jpegFrame = Buffer.from('ffc0000b080001000101011100', 'hex');
const jpegFixture = Buffer.concat([Buffer.from('ffd8', 'hex'), jpegFrame, Buffer.from('ffda0008010100003f0031ffd9', 'hex')]);

module.exports = { jpegFrame, jpegFixture, mp4Fixture };
