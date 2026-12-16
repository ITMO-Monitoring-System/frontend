// One coordinate system for the generated camera and its tracking responses.
const seats = [
  { x: 186, y: 170, scale: 0.8, shirt: '#6177b2', skin: '#d99772', hair: '#533735', long: true },
  { x: 480, y: 158, scale: 0.8, shirt: '#306c75', skin: '#f1bf95', hair: '#332f35' },
  { x: 774, y: 170, scale: 0.8, shirt: '#97615d', skin: '#ac7053', hair: '#252738', glasses: true },
  {
    x: 325,
    y: 302,
    scale: 1.22,
    shirt: '#4d60a6',
    skin: '#dba481',
    hair: '#2a2933',
    glasses: true,
  },
  { x: 640, y: 308, scale: 1.22, shirt: '#267777', skin: '#f5bc94', hair: '#573838', long: true },
];
export const tracks = seats.map(({ x, y, scale: s }, i) => ({
  id: i + 1,
  bbox: [(x - 44 * s) / 960, (y - 50 * s) / 540, (88 * s) / 960, (102 * s) / 540],
}));

function paint(ctx, tick) {
  function box(x, y, w, h, fill, r = 0) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }
  function oval(x, y, rx, ry, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI);
    ctx.fill();
  }
  function student({ x, y, scale, shirt, skin, hair, long, glasses }, index) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    box(-83, 73, 166, 110, '#333b51', 21);
    if (long) box(-47, -16, 94, 123, hair, 32);
    box(-74, 58, 148, 127, shirt, 42);
    oval(0, 63, 29, 17, '#16254e40');
    box(-18, 20, 36, 54, skin, 17);
    box(-18, 20, 36, 39, '#9b513b44', 14);

    ctx.rotate(0.033 * Math.sin(tick / 14 + index));
    oval(0, -7, 44, 47, hair);
    for (const dir of [-1, 1]) oval(dir * 36, 9, 7, 10, skin);
    box(-36, -32, 72, 81, skin, 31);
    ctx.save();
    ctx.rotate(long ? -0.44 : -0.2);
    oval(long ? -13 : 1, -36, long ? 33 : 39, 14, hair);
    ctx.restore();
    for (const dir of [-1, 1]) {
      box(dir * 15 - 8, -10, 16, 3, hair, 2);
      oval(dir * 15, 2, 3, (tick + 13 * index) % 37 === 0 ? 0.8 : 4, hair);
      if (glasses) {
        ctx.lineWidth = 2.7;
        ctx.strokeStyle = '#253248';
        ctx.beginPath();
        ctx.roundRect(dir * 16 - 14, -6, 28, 21, 9);
        ctx.stroke();
        box(-3, 0, 6, 3, '#253248');
      }
    }
    box(-2, 8, 4, 10, '#a959495c', 2);
    ctx.strokeStyle = '#964d48';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 17, 14, 0.32 * Math.PI, 0.68 * Math.PI);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    for (const dir of [-1, 1]) oval(dir * 62, 168, 26, 12, skin);
    box(-74, 98, 148, 81, '#7c8aa4', 7);
    box(-73, 101, 146, 78, '#acb8cb', 6);
    oval(0, 139, 8, 8, '#e3eaf5');
    box(-79, 177, 158, 5, '#62718d', 2);
    ctx.restore();
  }

  box(0, 0, 960, 540, '#53627a');
  box(132, 0, 696, 278, '#8997a9');
  for (let i = 0; i < 5; i++) {
    box(145 + i * 136, 30, 126, 132, '#cae0ed');
    box(145 + i * 136, 114, 126, 48, '#a5bacd');
    box(145 + i * 136, 67, 126, 5, '#adc1d4');
  }
  for (const x of [36, 884]) box(x, 0, 40, 287, '#43526d');
  box(0, 0, 960, 28, '#36465e');
  for (const x of [124, 408, 692]) box(x, 4, 144, 6, '#ebf3ff', 4);
  box(0, 240, 960, 138, '#3f516c');
  box(0, 292, 960, 30, '#cfa684');
  seats.slice(0, 3).forEach(student);
  box(0, 317, 960, 151, '#775447');
  box(0, 328, 960, 122, '#997264');
  box(0, 450, 960, 90, '#dab18f');
  seats.slice(3).forEach((seat, index) => student(seat, index + 3));
  box(0, 530, 960, 10, '#785849');
  for (const x of [104, 835]) {
    box(x, 401, 36, 75, '#364565', 8);
    box(x - 3, 398, 42, 10, '#242f4a', 4);
    box(x, 427, 36, 24, '#52668e');
  }
  box(20, 19, 201, 32, '#17243be8', 8);
  oval(37, 35, 4, 4, '#67e8bb');
  ctx.fillStyle = '#fff';
  ctx.font = '500 15px system-ui';
  ctx.fillText('Синтетическое видео', 50, 40);
}

function syntheticStream() {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.scale(2, 2);
  const stream = canvas.captureStream(8);
  const [track] = stream.getVideoTracks();
  track.getSettings = () => ({ width: 1920, height: 1080, frameRate: 8, resizeMode: 'none' });
  let tick = 0;
  const timer = setInterval(() => {
    if (track.readyState === 'ended') return clearInterval(timer);
    paint(ctx, ++tick);
  }, 125);
  paint(ctx, tick);
  return stream;
}

export function installCameraSource() {
  const camera = { label: 'Демо-камера', kind: 'videoinput', deviceId: 'synthetic' };
  Object.defineProperty(navigator, 'mediaDevices', {
    value: Object.assign(new EventTarget(), {
      enumerateDevices: async () => [camera],
      getSupportedConstraints: () => ({ width: true, height: true, resizeMode: true }),
      getUserMedia: async () => syntheticStream(),
    }),
  });
}
