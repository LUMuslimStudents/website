import type { Appearance } from '@stripe/stripe-js';

export type CheckoutAppearance = Omit<Appearance, 'rules'>;

/**
 * Appearance API theme matching the LUMS design tokens (light/dark).
 *
 * Keep the base theme fixed to `stripe` (it handles light/dark surfaces well
 * when driven by the variables below) so a live theme switch updates in place
 * without reloading the iframe.
 */
export const getCheckoutAppearance = (isDark: boolean): CheckoutAppearance => ({
  theme: 'stripe',
  inputs: 'spaced',
  labels: 'above',
  variables: isDark
    ? {
        colorPrimary: '#5198f6',
        colorBackground: '#0e111b',
        colorText: '#f2efe9',
        colorDanger: '#f87171',
        colorTextSecondary: '#b3ad9e',
        colorTextPlaceholder: '#8a8fa3',
        accessibleColorOnColorPrimary: '#0e111b',
        accessibleColorOnColorBackground: '#f2efe9',
        iconColor: '#b3ad9e',
        iconChevronDownColor: '#b3ad9e',
        iconCloseColor: '#b3ad9e',
        iconLoadingIndicatorColor: '#5198f6',
        logoColor: 'light',
        fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
        fontSizeBase: '16px',
        borderRadius: '12px',
        buttonBorderRadius: '12px',
        buttonBoxShadow: 'none',
        spacingUnit: '4px',
        buttonColorBackground: '#5198f6',
        buttonColorText: '#0e111b',
        labelColorText: '#f2efe9',
        inputColorBorder: '#2a2d3c',
        inputFocusColorBorder: '#5198f6',
        focusBoxShadow: '0 0 0 3px rgba(81, 152, 246, 0.25)',
      }
    : {
        colorPrimary: '#0b4ead',
        colorBackground: '#ffffff',
        colorText: '#24293d',
        colorDanger: '#db2424',
        colorTextSecondary: '#656a81',
        colorTextPlaceholder: '#8b8fa3',
        accessibleColorOnColorPrimary: '#ffffff',
        accessibleColorOnColorBackground: '#24293d',
        iconColor: '#656a81',
        iconChevronDownColor: '#656a81',
        iconCloseColor: '#656a81',
        iconLoadingIndicatorColor: '#0b4ead',
        logoColor: 'dark',
        fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
        fontSizeBase: '16px',
        borderRadius: '12px',
        buttonBorderRadius: '12px',
        buttonBoxShadow: 'none',
        spacingUnit: '4px',
        buttonColorBackground: '#0b4ead',
        buttonColorText: '#ffffff',
        labelColorText: '#24293d',
        inputColorBorder: '#e7ded0',
        inputFocusColorBorder: '#0b4ead',
        focusBoxShadow: '0 0 0 3px rgba(11, 78, 173, 0.16)',
      },
});
