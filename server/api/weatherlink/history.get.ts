/**
 * Last 24h of Sattele wind in 15-minute records (same shape as /api/measurement/history).
 * Query: stationId (only 92575, the id the app uses for Sattele).
 */
import { SATTELE_APP_ID, loadSatteleHistory } from '../../utils/satteleHistory'

const HOURS_24_SEC = 24 * 60 * 60

export default defineEventHandler(async (event) => {
	const stationId = ((getQuery(event).stationId as string | undefined) ?? SATTELE_APP_ID).trim()
	if (stationId !== SATTELE_APP_ID) {
		setResponseStatus(event, 404)
		return { error: 'No wind history for this station.' }
	}

	const to = Math.floor(Date.now() / 1000)
	const from = to - HOURS_24_SEC
	try {
		return { from, to, points: await loadSatteleHistory(from, to) }
	} catch (err) {
		console.error('[weatherlink/history] Failed to load wind history:', err instanceof Error ? err.message : err)
		setResponseStatus(event, 502)
		return { error: 'Failed to load wind history.' }
	}
})
