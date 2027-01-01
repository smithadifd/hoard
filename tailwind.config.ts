import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        'interest-heart': 'var(--interest-heart)',
        'price-tag': 'var(--price-tag)',
        'price-tag-foreground': 'var(--price-tag-foreground)',
        'price-low': 'var(--price-low)',
        'price-low-foreground': 'var(--price-low-foreground)',
        'price-return': 'var(--price-return)',
        'price-return-foreground': 'var(--price-return-foreground)',
        'chart-price': 'var(--chart-price)',
        'chart-muted': 'var(--chart-muted)',
        'chart-grid': 'var(--chart-grid)',
        'chart-card': 'var(--chart-card)',
        'chart-hairline': 'var(--chart-hairline)',
        // shadcn/ui CSS variable colors
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        // Semantic accent colors
        teal: '#14B8A6',
        gold: '#F59E0B',
        // Deal quality indicators
        deal: {
          great: '#14B8A6',
          good: '#22c55e',
          okay: '#FACC15',
          poor: '#ef4444',
        },
        // Surface hierarchy (direct use for fine-grained control)
        surface: {
          lowest: '#0E0E0E',
          base: '#131313',
          low: '#1C1B1B',
          DEFAULT: '#201F1F',
          high: '#2A2A2A',
          highest: '#353534',
        },
      },
      fontFamily: {
        headline: ['var(--font-jakarta)', 'Plus Jakarta Sans', 'sans-serif'],
        body: ['var(--font-manrope)', 'Manrope', 'sans-serif'],
        label: ['var(--font-grotesk)', 'Space Grotesk', 'sans-serif'],
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
    },
  },
  plugins: [],
};

export default config;
