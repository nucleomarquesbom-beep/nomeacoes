import { findZeroZeroShieldLink } from './shield-service.mjs';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const team = String(req.query?.team || '').trim();
  if (!team) return res.status(400).json({ error: 'TEAM_REQUIRED' });

  try {
    const result = await findZeroZeroShieldLink(team);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(result);
  } catch (error) {
    console.error('[ESCUDO-LINK]', { team, error: error?.message || error });
    return res.status(404).json({
      error: 'ZEROZERO_LINK_NOT_FOUND',
      detail: error?.message || 'LINK_NOT_FOUND'
    });
  }
}
