(function (root) {
  'use strict';
  const palettes = Object.freeze({
    Ink: ['#4a4c45','#292b25','#10120e','#030502','#576c45'],
    Ocean: ['#73b7cd','#276787','#103550','#031729','#2a6884'],
    Plum: ['#cd99bf','#875379','#462345','#1d0b22','#855278'],
    Ember: ['#efaf87','#b45c3e','#682f26','#280e0d','#9b4a32']
  });
  function normalize(input = {}) {
    const text = (value, n) => typeof value === 'string' ? value.trim().slice(0,n) : '';
    const photo = input?.photo;
    return {
      name: text(input?.name, 30), greeting: text(input?.greeting, 64),
      color: Object.hasOwn(palettes, input?.color) ? input.color : 'Ink',
      photo: typeof photo === 'string' && photo.length < 600000 &&
        /^data:image\/jpeg;base64,[a-zA-Z0-9+/]+={0,2}$/.test(photo) ? photo : ''
    };
  }
  // Re-encode pixels only. Never save a filename or original metadata.
  async function portrait(file) {
    if (!file || !['image/png','image/jpeg','image/webp'].includes(file.type) || file.size>8*1024*1024)
      throw Error('Choose a PNG, JPEG or WebP under 8 MB.');
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 448;
      const size = Math.min(bitmap.width,bitmap.height);
      canvas.getContext('2d').drawImage(bitmap,(bitmap.width-size)/2,(bitmap.height-size)/2,size,size,0,0,448,448);
      const photo = normalize({photo:canvas.toDataURL('image/jpeg',.86)}).photo;
      if (!photo) throw Error('Try a smaller picture.');
      return photo;
    } finally { bitmap.close(); }
  }
  root.BlackOrbAppearance={normalize,palettes,portrait};
  if(typeof module!=='undefined')module.exports=root.BlackOrbAppearance;
})(globalThis);
