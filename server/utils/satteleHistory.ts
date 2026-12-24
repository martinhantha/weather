/**
 * Sattele wind history.
 * The WeatherLink archive serves 15-minute records of Sattele NEW; we copy them into Mongo (`wind_history`),
 * so history is kept and gaps from server downtime (up to a day) refill on the next poll.
 * Stored under 92575, the id the app uses for Sattele. Speeds are km/h.
 */
import crypto from 'node:crypto'
import mongoose from 'mongoose'
import { WindSample } from '../models/windSample.model'

export const SATTELE_APP_ID = '92575'
const SATTELE_WL_ID = '250759'
const HOURS_24_SEC = 24 * 60 * 60
const ARCHIVE_CACHE_TTL_MS = 10 * 60 * 1000

type SattelePoint = { ts: number; max: number | null; average: number | null; dir: number | null }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const M = WindSample as any

/** Only for reads without a database, so page visits do not each hit WeatherLink. */
let archiveCache: { expiresAt: number; points: SattelePoint[] } | null = null

function mphToKmh(value: unknown): number | null {
	if (value == null) return null
	const mph = Number(value)
	return Number.isFinite(mph) ? Math.round(mph * 1.609344) : null
}

function sign(apiSecret: string, params: Record<string, string>): string {
	const str = Object.keys(params)
		.sort()
		.map((k) => k + params[k])
		.join('')
	return crypto.createHmac('sha256', apiSecret).update(str).digest('hex')
}

/** WeatherLink allows at most 24h per request. */
async function fetchSatteleArchive(): Promise<SattelePoint[]> {
	const config = useRuntimeConfig()
	const apiKey = (config.weatherlinkApiKey as string)?.trim()
	const apiSecret = (config.weatherlinkApiSecret as string)?.trim()
	if (!apiKey || !apiSecret) throw new Error('WeatherLink API credentials not configured')

	const to = Math.floor(Date.now() / 1000)
	const params = {
		'api-key': apiKey,
		'start-timestamp': String(to - HOURS_24_SEC),
		'end-timestamp': String(to),
	}
	const url = `https://api.weatherlink.com/v2/historic/${SATTELE_WL_ID}?${new URLSearchParams(params)}`

	let data: { sensors?: Array<{ data?: Array<Record<string, unknown>> }> }
	try {
		data = await $fetch(url, { timeout: 15_000, headers: { 'X-Api-Secret': apiSecret } })
	} catch {
		const t = String(to)
		const signature = sign(apiSecret, { ...params, t, 'station-id': SATTELE_WL_ID })
		data = await $fetch(`${url}&api-signature=${signature}&t=${t}`, { timeout: 15_000 })
	}

	const points: SattelePoint[] = []
	for (const sensor of data.sensors ?? []) {
		for (const row of sensor.data ?? []) {
			const ts = Number(row.ts)
			const average = mphToKmh(row.wind_speed_avg)
			const max = mphToKmh(row.wind_speed_hi)
			if (!Number.isFinite(ts) || (average == null && max == null)) continue
			const dir = row.wind_dir_of_prevail == null ? NaN : Number(row.wind_dir_of_prevail)
			points.push({ ts, max, average, dir: Number.isFinite(dir) ? dir : null })
		}
	}
	return points.sort((a, b) => a.ts - b.ts)
}

/** Never log the request itself: ofetch puts the URL, and with it the api-key, into its message. */
function errorText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).replace(/(api-key|api-signature)=[^&\s"]+/g, '$1=…')
}

/** Fetch the last 24h from WeatherLink and upsert them into `wind_history`. */
export async function saveSatteleHistory(): Promise<void> {
	if (mongoose.connection.readyState !== 1) return
	try {
		const points = await fetchSatteleArchive()
		if (points.length === 0) return
		await M.bulkWrite(
			points.map((point) => ({
				updateOne: {
					filter: { station: SATTELE_APP_ID, ts: point.ts },
					update: { $set: point },
					upsert: true,
				},
			})),
			{ ordered: false },
		)
	} catch (err) {
		console.error('[satteleHistory] save failed:', errorText(err))
	}
}

/** History from Mongo; without a DB (or when it has nothing yet) read the WeatherLink archive directly. */
export async function loadSatteleHistory(from: number, to: number): Promise<SattelePoint[]> {
	if (mongoose.connection.readyState === 1) {
		try {
			const docs: SattelePoint[] = await M.find({ station: SATTELE_APP_ID, ts: { $gte: from, $lte: to } })
				.select('-_id ts average max dir')
				.sort({ ts: 1 })
				.lean()
			if (docs.length) return docs
		} catch (err) {
			console.error('[satteleHistory] load failed:', errorText(err))
		}
	}
	if (!archiveCache || archiveCache.expiresAt <= Date.now()) {
		try {
			archiveCache = { expiresAt: Date.now() + ARCHIVE_CACHE_TTL_MS, points: await fetchSatteleArchive() }
		} catch (err) {
			throw new Error(errorText(err))
		}
	}
	return archiveCache.points.filter((point) => point.ts >= from && point.ts <= to)
}
