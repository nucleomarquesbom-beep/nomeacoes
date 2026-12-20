import fs from 'node:fs/promises';
import path from 'node:path';

function normalize(value = '') {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\b(?:sad|sduq|oaf|sdq)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

export default async function handler(req, res) {
  if (req.method && req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const directory = path.join(process.cwd(), 'public', 'escudos');
    const files = await fs.readdir(directory, { withFileTypes: true });
    const shields = {};

    for (const file of files) {
      if (!file.isFile() || !/\.(png|jpe?g|webp|svg)$/i.test(file.name)) continue;
      const base = path.parse(file.name).name;
      const key = normalize(base);
      if (!key) continue;
      shields[key] = { url: '/escudos/' + encodeURIComponent(file.name), file: file.name, name: base };
    }

    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    return res.status(200).json({ shields, count: Object.keys(shields).length, source: 'Biblioteca local do Núcleo' });
  } catch (error) {
    console.error('[ESCUDOS-LOCAL]', error);
    return res.status(500).json({ shields: {}, count: 0, error: 'LOCAL_SHIELD_INVENTORY_FAILED' });
  }
}
