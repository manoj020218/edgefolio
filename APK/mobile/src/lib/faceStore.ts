import { Preferences } from '@capacitor/preferences';

// Cloud mode: the face template (192 numbers) lives only on this phone, never on our servers.
// Key: ef_face_<ORG>_<empId>. LAN/EDGE mode does not use this (templates stay on the company PC).
const PREFIX = 'ef_face_';

export interface LocalTemplate {
  embedding: number[];
  enrolledAt: string;
}

const keyFor = (orgCode: string, empId: string) => `${PREFIX}${orgCode.toUpperCase()}_${empId}`;

export async function getLocalTemplate(orgCode: string, empId: string): Promise<LocalTemplate | null> {
  const { value } = await Preferences.get({ key: keyFor(orgCode, empId) });
  if (!value) return null;
  try {
    const t = JSON.parse(value) as LocalTemplate;
    return Array.isArray(t.embedding) && t.embedding.length > 0 ? t : null;
  } catch {
    return null;
  }
}

export async function saveLocalTemplate(orgCode: string, empId: string, embedding: number[]): Promise<void> {
  const t: LocalTemplate = { embedding, enrolledAt: new Date().toISOString() };
  await Preferences.set({ key: keyFor(orgCode, empId), value: JSON.stringify(t) });
}

export async function clearLocalTemplate(orgCode: string, empId: string): Promise<void> {
  await Preferences.remove({ key: keyFor(orgCode, empId) });
}

// "Change company": drop every template saved for that company on this phone.
export async function clearOrgTemplates(orgCode: string): Promise<void> {
  const { keys } = await Preferences.keys();
  const prefix = `${PREFIX}${orgCode.toUpperCase()}_`;
  await Promise.all(keys.filter((k) => k.startsWith(prefix)).map((key) => Preferences.remove({ key })));
}
