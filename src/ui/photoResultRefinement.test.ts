import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./PhotoResult.tsx', import.meta.url), 'utf8');
const recommendations = source.slice(source.indexOf('function RecommendationDetail('), source.indexOf('export function PhotoResult('));
const shopping = source.slice(source.indexOf('function Shopping('), source.indexOf('function Refinement('));
const photoResult = source.slice(source.indexOf('export function PhotoResult('));

describe('PhotoResult refinement state contract', () => {
  it('owns recommendation refinement hooks unconditionally before the empty-idea recovery branch', () => {
    const draftHook = recommendations.indexOf("const [refinementDraft, setRefinementDraft] = useState('');");
    const openHook = recommendations.indexOf("const [refinementOpen, setRefinementOpen] = useState(false);");
    const emptyGuard = recommendations.indexOf('if (!idea) {');

    expect(draftHook).toBeGreaterThanOrEqual(0);
    expect(openHook).toBeGreaterThan(draftHook);
    expect(emptyGuard).toBeGreaterThan(openHook);
    expect(photoResult).not.toContain('const [refinementDraft, setRefinementDraft]');
    expect(photoResult).not.toContain('const [refinementOpen, setRefinementOpen]');
  });

  it('keeps recommendation refinement controlled across empty, overview and detail states', () => {
    const forms = recommendations.match(/<Refinement\b/g) ?? [];
    expect(forms).toHaveLength(3);
    expect(recommendations).toContain('value={refinementDraft}');
    expect(recommendations).toContain('onChange={setRefinementDraft}');
    expect(recommendations).toContain('open={refinementOpen}');
    expect(recommendations).toContain('onOpenChange={setRefinementOpen}');
    expect(recommendations).toContain("setRefinementDraft(''); setRefinementOpen(false)");
  });

  it('covers each recommendation refinement call-site independently with controlled props', () => {
    const detail = source.slice(source.indexOf('function RecommendationDetail('), source.indexOf('function RecommendationOverview('));
    const overview = source.slice(source.indexOf('function RecommendationOverview('), source.indexOf('function Recommendations('));
    const emptyRecovery = recommendations.slice(recommendations.indexOf('if (!idea) {'), recommendations.indexOf('return detailOpen ? ('));

    for (const component of [detail, overview, emptyRecovery]) {
      const forms = component.match(/<Refinement\\b/g) ?? [];
      expect(forms).toHaveLength(1);
      expect(component).toContain('value={refinementDraft}');
      expect(component).toContain('onChange={onDraftChange}');
      expect(component).toContain('open={refinementOpen}');
      expect(component).toContain('onOpenChange={onRefinementOpenChange}');
    }
  });

  it('renders exactly one controlled shopping refinement outside empty/unavailable result guards', () => {
    expect(shopping).not.toContain('<Refinement');
    expect(photoResult.match(/<Refinement\b/g) ?? []).toHaveLength(1);
    expect(photoResult).toContain('value={shopDraft}');
    expect(photoResult).toContain('onChange={setShopDraft}');
    expect(photoResult).toContain('open={shopRefineOpen}');
    expect(photoResult).toContain('onOpenChange={setShopRefineOpen}');
    expect(photoResult).toContain('<Shopping data={data}');
    expect(photoResult).toContain('<Refinement onRefine={onRefine} value={shopDraft}');
  });
});
