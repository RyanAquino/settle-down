import { theme } from '@/utils/theme';
import { contrast, smallTextContrast } from './support/contrast';

// Labels use these at 12 to 15 px, so each needs 4.5:1 on every light surface.
// theme.success and theme.warn are for dots, fills and borders only.
test.each(['ink', 'inkMuted', 'accent', 'danger', 'successText', 'warnText'] as const)(
  'theme.%s is readable as small text on every surface',
  (token) => {
    for (const surface of [theme.surface, theme.surfaceAlt, theme.bg]) {
      expect(contrast(theme[token], surface)).toBeGreaterThanOrEqual(smallTextContrast);
    }
  },
);
