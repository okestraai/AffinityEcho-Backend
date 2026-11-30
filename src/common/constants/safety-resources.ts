// Safety and crisis resources by country. Add a country by adding an entry to RESOURCES_BY_COUNTRY.

export interface SafetyResources {
  emergency: {
    title: string;
    description: string;
    number: string | null;
    available: string;
  };
  categories: Array<{
    id: string;
    title: string;
    icon: string;
    resources: Array<Record<string, unknown>>;
  }>;
  disclaimer: string;
}

const SELF_CARE = {
  id: 'self-care',
  title: 'Self-Care Resources',
  icon: 'Sparkles',
  resources: [
    {
      name: 'Mindfulness & Meditation',
      description: 'Free guided exercises for stress relief',
      tips: [
        'Practice deep breathing: 4 counts in, 7 counts hold, 8 counts out',
        'Try progressive muscle relaxation',
        'Use grounding techniques: name 5 things you see, 4 you touch, 3 you hear',
        'Journal your thoughts and feelings',
      ],
    },
    {
      name: 'Healthy Boundaries',
      description: 'Tips for protecting your time and energy',
      tips: [
        'Set clear limits on your time and stick to them',
        'Learn to say no without guilt',
        'Document incidents and keep records',
        'Identify people you trust for support',
        'Take regular breaks',
      ],
    },
    {
      name: 'Building Resilience',
      description: 'Strategies for long-term wellbeing',
      tips: [
        'Maintain connections with supportive people',
        'Engage in regular physical activity',
        'Practice self-compassion and positive self-talk',
        'Seek professional help when needed',
        'Celebrate small victories and progress',
      ],
    },
  ],
};

const US: SafetyResources = {
        emergency: {
          title: 'Emergency Services',
          description:
            'If you are in immediate danger, call emergency services',
          number: '911',
          available: '24/7',
        },
        categories: [
          {
            id: 'mental-health',
            title: 'Mental Health Support',
            icon: 'Brain',
            resources: [
              {
                name: '988 Suicide & Crisis Lifeline',
                description: '24/7 support for people in distress',
                phone: '988',
                text: 'Text HOME to 741741',
                website: 'https://988lifeline.org',
                available: '24/7',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'Crisis Text Line',
                description: 'Free, 24/7 text-based mental health support',
                text: 'Text HELLO to 741741',
                website: 'https://www.crisistextline.org',
                available: '24/7',
                languages: ['English'],
              },
              {
                name: 'NAMI Helpline',
                description: 'National Alliance on Mental Illness helpline',
                phone: '1-800-950-NAMI (6264)',
                website: 'https://www.nami.org/help',
                available: 'Mon-Fri, 10am-10pm ET',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'SAMHSA National Helpline',
                description: 'Free referrals and information service',
                phone: '1-800-662-4357',
                website: 'https://www.samhsa.gov/find-help/national-helpline',
                available: '24/7, 365 days a year',
                languages: ['English', 'Spanish'],
              },
            ],
          },
          {
            id: 'workplace',
            title: 'Workplace Support',
            icon: 'Building2',
            resources: [
              {
                name: 'EEOC (Equal Employment Opportunity Commission)',
                description: 'Federal agency handling workplace discrimination',
                phone: '1-800-669-4000',
                website: 'https://www.eeoc.gov',
                available: 'Mon-Fri, 8am-8pm ET',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'Department of Labor',
                description: 'Workers rights and workplace safety',
                phone: '1-866-487-2365',
                website: 'https://www.dol.gov',
                available: 'Mon-Fri, 8am-5pm ET',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'Workplace Fairness',
                description: 'Information about workplace rights',
                website: 'https://www.workplacefairness.org',
                available: 'Online 24/7',
                languages: ['English'],
              },
            ],
          },
          {
            id: 'identity',
            title: 'Identity-Specific Support',
            icon: 'Heart',
            resources: [
              {
                name: 'The Trevor Project',
                description: 'Crisis intervention for LGBTQ+ youth',
                phone: '1-866-488-7386',
                text: 'Text START to 678-678',
                website: 'https://www.thetrevorproject.org',
                available: '24/7',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'Trans Lifeline',
                description: 'Support for transgender people',
                phone: '877-565-8860',
                website: 'https://translifeline.org',
                available: '24/7',
                languages: ['English', 'Spanish'],
              },
              {
                name: 'StopAAPIHate',
                description: 'Reporting center for anti-Asian hate',
                website: 'https://stopaapihate.org',
                available: 'Online 24/7',
                languages: [
                  'English',
                  'Chinese',
                  'Japanese',
                  'Korean',
                  'Vietnamese',
                  'Thai',
                ],
              },
              {
                name: "National Indigenous Women's Resource Center",
                description: 'Support for Native women',
                phone: '1-855-649-7299',
                website: 'https://www.niwrc.org',
                available: 'Mon-Fri, 9am-5pm CT',
                languages: ['English'],
              },
            ],
          },
          {
            id: 'self-care',
            title: 'Self-Care Resources',
            icon: 'Sparkles',
            resources: [
              {
                name: 'Mindfulness & Meditation',
                description: 'Free guided exercises for stress relief',
                tips: [
                  'Practice deep breathing: 4 counts in, 7 counts hold, 8 counts out',
                  'Try progressive muscle relaxation',
                  'Use grounding techniques: name 5 things you see, 4 you touch, 3 you hear',
                  'Journal your thoughts and feelings',
                ],
              },
              {
                name: 'Workplace Boundaries',
                description: 'Tips for maintaining healthy boundaries',
                tips: [
                  'Set clear work hours and stick to them',
                  'Learn to say no without guilt',
                  'Document incidents and keep records',
                  'Identify trusted colleagues for support',
                  'Take regular breaks during the workday',
                ],
              },
              {
                name: 'Building Resilience',
                description: 'Strategies for long-term wellbeing',
                tips: [
                  'Maintain connections with supportive people',
                  'Engage in regular physical activity',
                  'Practice self-compassion and positive self-talk',
                  'Seek professional help when needed',
                  'Celebrate small victories and progress',
                ],
              },
            ],
          },
        ],
        disclaimer:
          'These resources are provided for informational purposes only. If you are in immediate danger, please call 911 or your local emergency services. Affinity is not a crisis service provider.',
      };

const INTERNATIONAL: SafetyResources = {
  emergency: {
    title: 'Emergency Services',
    description:
      'If you are in immediate danger, call your local emergency number',
    number: null,
    available: '24/7',
  },
  categories: [
    {
      id: 'mental-health',
      title: 'Mental Health Support',
      icon: 'Brain',
      resources: [
        {
          name: 'Find A Helpline',
          description:
            'Free, confidential helplines in your country, by phone, text or chat',
          website: 'https://findahelpline.com',
          available: 'Online 24/7',
          languages: ['Many languages'],
        },
        {
          name: 'IASP Crisis Centres',
          description:
            'International Association for Suicide Prevention directory of crisis centres',
          website: 'https://www.iasp.info/crisis-centres-helplines/',
          available: 'Online 24/7',
          languages: ['Many languages'],
        },
        {
          name: 'Befrienders Worldwide',
          description: 'Emotional support centres around the world',
          website: 'https://befrienders.org',
          available: 'Varies by centre',
          languages: ['Many languages'],
        },
      ],
    },
    SELF_CARE,
  ],
  disclaimer:
    'These resources are provided for informational purposes only. If you are in immediate danger, please call your local emergency number. Affinity Echo is not a crisis service provider.',
};

// Sources checked 29 Nov 2026; recheck each number before adding a country or once a year.
const INTERNATIONAL_LINES = INTERNATIONAL.categories[0].resources;

function country(
  number: string,
  description: string,
  lines: Array<Record<string, unknown>>,
): SafetyResources {
  return {
    emergency: { title: 'Emergency Services', description, number, available: '24/7' },
    categories: [
      {
        id: 'mental-health',
        title: 'Mental Health Support',
        icon: 'Brain',
        resources: [...lines, ...INTERNATIONAL_LINES],
      },
      SELF_CARE,
    ],
    disclaimer: `These resources are provided for informational purposes only. If you are in immediate danger, please call ${number}. Affinity Echo is not a crisis service provider.`,
  };
}

// nhs.uk, samaritans.org, giveusashout.org
const GB = country('999', 'If you are in immediate danger, call 999. For urgent mental health help that is not an emergency, call NHS 111.', [
  { name: 'Samaritans', description: 'Free, confidential support for anyone struggling', phone: '116 123', website: 'https://www.samaritans.org', available: '24/7' },
  { name: 'Shout', description: 'Free, confidential text support', text: 'Text SHOUT to 85258', website: 'https://giveusashout.org', available: '24/7' },
]);

// canada.ca, 988.ca
const CA = country('911', 'If you are in immediate danger, call 911.', [
  { name: '9-8-8 Suicide Crisis Helpline', description: 'Call or text for suicide prevention support', phone: '988', text: 'Text 988', website: 'https://988.ca', available: '24/7' },
  { name: 'Kids Help Phone', description: 'Support for young people', phone: '1-800-668-6868', text: 'Text CONNECT to 686868', website: 'https://kidshelpphone.ca', available: '24/7' },
  { name: 'Hope for Wellness Help Line', description: 'Support for Indigenous peoples', phone: '1-855-242-3310', website: 'https://www.hopeforwellness.ca', available: '24/7' },
]);

// dghs.mohfw.gov.in (Tele-MANAS), 112.gov.in
const IN = country('112', 'If you are in immediate danger, call 112.', [
  { name: 'Tele-MANAS', description: 'Free government mental health helpline in about 20 languages', phone: '14416', website: 'https://telemanas.mohfw.gov.in', available: '24/7' },
]);

// westerncape.gov.za, sadag.org
const ZA = country('112', 'If you are in immediate danger, call 112 from a mobile, 10111 for the police or 10177 for an ambulance.', [
  { name: 'SADAG Suicide Crisis Helpline', description: 'South African Depression and Anxiety Group', phone: '0800 567 567', website: 'https://www.sadag.org', available: '24/7' },
]);

// lifeline.org.au, infrastructure.gov.au
const AU = country('000', 'If you are in immediate danger, call Triple Zero (000).', [
  { name: 'Lifeline', description: 'Crisis support and suicide prevention by phone, text or chat', phone: '13 11 14', text: 'Text 0477 13 11 14', website: 'https://www.lifeline.org.au', available: '24/7' },
]);

// Emergency numbers only: these countries' crisis lines couldn't be confirmed, so the international helplines stand in.
// nationalpolice.go.ke
const KE = country('999', 'If you are in immediate danger, call 999 or 112.', []);
// ncc.gov.ng (coverage of 112 may vary by state)
const NG = country('112', 'If you are in immediate danger, call 112.', []);
// 112 is Ghana's single emergency number; police 191 and ambulance 193 may also work
const GH = country('112', 'If you are in immediate danger, call 112.', []);

const RESOURCES_BY_COUNTRY: Record<string, SafetyResources> = {
  US,
  GB,
  CA,
  IN,
  ZA,
  AU,
  KE,
  NG,
  GH,
};

// Members who haven't said where they are yet keep the US set they always had, plus the international lines.
const NO_COUNTRY: SafetyResources = {
  ...US,
  categories: US.categories.map((c) =>
    c.id === 'mental-health'
      ? { ...c, resources: [...c.resources, ...INTERNATIONAL.categories[0].resources] }
      : c,
  ),
};

export function getSafetyResources(countryCode?: string | null): SafetyResources {
  if (!countryCode) return NO_COUNTRY;
  return RESOURCES_BY_COUNTRY[countryCode.toUpperCase()] ?? INTERNATIONAL;
}

// One line for emails, notices and AI replies: the US crisis line, or the international fallback.
export function crisisLine(countryCode?: string | null): string {
  const code = (countryCode ?? '').toUpperCase();
  if (code === 'US' || !code)
    return 'call or text 988 (Suicide & Crisis Lifeline), or 911 in an emergency';
  const number = RESOURCES_BY_COUNTRY[code]?.emergency.number;
  return number
    ? `call ${number} in an emergency, or find a helpline at findahelpline.com`
    : 'call your local emergency number, or find a helpline at findahelpline.com';
}
