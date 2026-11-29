import test from 'node:test';
import assert from 'node:assert/strict';
import { esVideo, obtenerVideoLocal } from '../src/visor/videosLocales';

test('solo acepta archivos de vídeo', () => {
  assert.ok(esVideo(new File([], 'paloma.mp4', { type: 'video/mp4' })));
  assert.ok(esVideo(new File([], 'IMG_0001.MOV', { type: '' })));
  assert.ok(!esVideo(new File([], 'foto.jpg', { type: 'image/jpeg' })));
});

test('sin IndexedDB no rompe el visor: simplemente no hay vídeo guardado', async () => {
  assert.equal(await obtenerVideoLocal('nerve-floss'), undefined);
});
