import { describe, expect, it } from 'vitest';
import { createEventSchema } from '../src/events/validation.js';

const base = {
  organizerType: 'merchant',
  merchantId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  organizerName: 'Café Bohemio',
  title: 'Noche de jazz',
  description: 'Una noche de jazz en vivo.',
  category: 'musical',
  startsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  endsAt: new Date(Date.now() + 30 * 86_400_000 + 3 * 3600_000).toISOString(),
  venue: { name: 'Café Bohemio', address: 'Cl. 11 #3-45, Bogotá', location: { lat: 4.5981, lng: -74.0758 } },
  ticketed: true,
  priceCents: 2500000,
};

describe('createEventSchema', () => {
  it('acepta un evento válido', () => {
    expect(createEventSchema.safeParse(base).success).toBe(true);
  });

  it('rechaza endsAt antes de startsAt', () => {
    const result = createEventSchema.safeParse({ ...base, endsAt: new Date(new Date(base.startsAt).getTime() - 3600_000).toISOString() });
    expect(result.success).toBe(false);
  });

  it('rechaza que un usuario (no merchant) venda boletas', () => {
    const result = createEventSchema.safeParse({ ...base, organizerType: 'user', ticketed: true });
    expect(result.success).toBe(false);
  });

  it('rechaza priceCents > 0 si no es ticketed', () => {
    const result = createEventSchema.safeParse({ ...base, ticketed: false, priceCents: 1000 });
    expect(result.success).toBe(false);
  });

  it('rechaza organizerType merchant sin merchantId', () => {
    const { merchantId, ...withoutMerchantId } = base;
    void merchantId;
    const result = createEventSchema.safeParse(withoutMerchantId);
    expect(result.success).toBe(false);
  });

  it('rechaza coordenadas fuera de rango', () => {
    const result = createEventSchema.safeParse({
      ...base,
      venue: { ...base.venue, location: { lat: 200, lng: 0 } },
    });
    expect(result.success).toBe(false);
  });

  it('rellena los valores por defecto (tags, descriptionAiGenerated)', () => {
    const result = createEventSchema.safeParse(base);
    expect(result.data.tags).toEqual([]);
    expect(result.data.descriptionAiGenerated).toBe(false);
  });
});

describe('Parche en Vivo que ya terminó', () => {
  it('rechaza un parche que empezó hace 10 minutos y terminó hace 5', () => {
    const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
    const result = createEventSchema.safeParse({ ...base, isLive: true, startsAt: minutesAgo(10), endsAt: minutesAgo(5) });
    expect(result.success).toBe(false);
    expect(result.error.issues.map((i) => i.message)).toContain('el evento ya terminó');
  });

  // Auditoría de seguridad (2026-11-28).
  it.each(['javascript:alert(1)', 'data:image/png;base64,AAAA', 'http://img.example/x.png'])('rechaza la portada %s (solo https)', (url) => {
    expect(createEventSchema.safeParse({ ...base, coverImageUrl: url }).success).toBe(false);
  });

  it('acepta una portada https', () => {
    expect(createEventSchema.safeParse({ ...base, coverImageUrl: 'https://img.example/x.png' }).success).toBe(true);
  });

  it('rechaza un evento que dura más de 14 días o empieza a más de un año', () => {
    const now = Date.now();
    const at = (d) => new Date(now + d * 86_400_000).toISOString();
    expect(createEventSchema.safeParse({ ...base, startsAt: at(1), endsAt: at(16) }).success).toBe(false);
    expect(createEventSchema.safeParse({ ...base, startsAt: at(400), endsAt: at(400.1) }).success).toBe(false);
    expect(createEventSchema.safeParse({ ...base, startsAt: at(1), endsAt: at(2) }).success).toBe(true);
  });
});

