import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const resultSource = readFileSync(new URL('./PhotoResult.tsx', import.meta.url), 'utf8');
const homeSource = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');

describe('product discovery stays a separate result follow-up', () => {
  it('keeps the home intent chooser limited to the five canonical modes', () => {
    expect(homeSource).toContain("['create',");
    expect(homeSource).toContain("['improve',");
    expect(homeSource).toContain("['fix',");
    expect(homeSource).toContain("['cook',");
    expect(homeSource).toContain("['surprise',");
    expect(homeSource).not.toContain("['shop',");
  });

  it('offers product matches from the current analysis without another analysis request', () => {
    expect(resultSource).toContain("const productData = selectResult(result, 'shop');");
    expect(resultSource).toContain("label={productsOpen ? 'Hide matching products' : 'Explore matching products'}");
    expect(resultSource).toContain('hint="Shows product matches from this photo without running another analysis."');
    expect(resultSource).toContain('onPress={() => setProductsOpen(!productsOpen)}');
    expect(resultSource).toContain('<Shopping data={productData} candidates={result.intelligence.rankedCandidates} onOpenProduct={onOpenProduct} />');
  });

  it('keeps product discovery disclosure accessible and retains safe-link handling', () => {
    expect(resultSource).toContain('expanded={productsOpen}');
    expect(resultSource).toContain('isSafeExternalHttpUrl(item.url) ? () => onOpenProduct(item.url) : undefined');
    expect(resultSource).toContain('Product search unavailable');
    expect(resultSource).toContain('No matching products yet');
  });
});
