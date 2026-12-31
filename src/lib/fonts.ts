import { Manrope, Plus_Jakarta_Sans, Space_Grotesk } from 'next/font/google';

const manrope = Manrope({ subsets: ['latin'], variable: '--font-manrope' });
const jakarta = Plus_Jakarta_Sans({ subsets: ['latin'], variable: '--font-jakarta' });
const grotesk = Space_Grotesk({ subsets: ['latin'], variable: '--font-grotesk' });

export const fontClasses = `${manrope.variable} ${jakarta.variable} ${grotesk.variable} font-body`;
