import { createECDH, randomBytes } from 'node:crypto';

/** Keys like a browser's subscription has: a P-256 point and a 16-byte secret. */
export function browserKeys(): { p256dh: string; auth: string } {
	return {
		p256dh: createECDH('prime256v1').generateKeys('base64url'),
		auth: randomBytes(16).toString('base64url'),
	};
}
