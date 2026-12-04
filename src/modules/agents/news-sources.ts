import { NewsCategory } from './agents-settings';

// Where the News agent reads the day's stories. Public RSS/Atom feeds only (LinkedIn has no public
// feed and forbids scraping). Each was checked live on 2026-12-04; feeds that refuse automated readers
// (The Guardian, Newsweek, Migration Policy Institute) were swapped for ones that allow them. "lean" is a rough label used only to
// spot stories reported across the spectrum, which rank higher.
export type Lean = 'left' | 'center-left' | 'center' | 'center-right' | 'right' | 'libertarian' | 'neutral';

export interface NewsSource {
  id: string;
  name: string;
  url: string;
  category: NewsCategory;
  lean: Lean;
  // How old an item may be, for sources that rarely publish (default 2 days).
  freshDays?: number;
}

const google = (q: string, window = '7d') =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:${window}`)}&hl=en-US&gl=US&ceid=US:en`;

export const NEWS_SOURCES: NewsSource[] = [
  // General and politics, across the spectrum
  { id: 'npr-news', name: 'NPR News', url: 'https://feeds.npr.org/1001/rss.xml', category: 'general', lean: 'center-left' },
  { id: 'npr-politics', name: 'NPR Politics', url: 'https://feeds.npr.org/1014/rss.xml', category: 'politics', lean: 'center-left' },
  { id: 'npr-business', name: 'NPR Business', url: 'https://feeds.npr.org/1006/rss.xml', category: 'business', lean: 'center-left' },
  { id: 'npr-race', name: 'NPR Race', url: 'https://feeds.npr.org/1015/rss.xml', category: 'identity', lean: 'center-left' },
  { id: 'bbc-us', name: 'BBC US & Canada', url: 'https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml', category: 'general', lean: 'center' },
  { id: 'bbc-business', name: 'BBC Business', url: 'https://feeds.bbci.co.uk/news/business/rss.xml', category: 'business', lean: 'center' },
  { id: 'axios', name: 'Axios', url: 'https://api.axios.com/feed/', category: 'general', lean: 'center' },
  { id: 'the-hill', name: 'The Hill', url: 'https://thehill.com/feed/', category: 'politics', lean: 'center' },
  { id: 'politico', name: 'Politico', url: 'https://rss.politico.com/politics-news.xml', category: 'politics', lean: 'center' },
  { id: 'nyt-politics', name: 'NYT Politics', url: 'https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml', category: 'politics', lean: 'center-left' },
  { id: 'nyt-business', name: 'NYT Business', url: 'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml', category: 'business', lean: 'center-left' },
  { id: 'wapo-business', name: 'Washington Post Business', url: 'https://feeds.washingtonpost.com/rss/business', category: 'business', lean: 'center-left' },
  { id: 'prism', name: 'Prism', url: 'https://prismreports.org/feed/', category: 'identity', lean: 'left' },
  { id: 'vox', name: 'Vox', url: 'https://www.vox.com/rss/index.xml', category: 'politics', lean: 'left' },
  { id: 'mother-jones', name: 'Mother Jones', url: 'https://www.motherjones.com/feed/', category: 'politics', lean: 'left' },
  { id: 'cbs-moneywatch', name: 'CBS MoneyWatch', url: 'https://www.cbsnews.com/latest/rss/moneywatch', category: 'business', lean: 'center' },
  { id: 'rcp', name: 'RealClearPolitics', url: 'https://www.realclearpolitics.com/index.xml', category: 'politics', lean: 'center-right' },
  { id: 'fox-politics', name: 'Fox News Politics', url: 'https://moxie.foxnews.com/google-publisher/politics.xml', category: 'politics', lean: 'right' },
  { id: 'fox-business', name: 'Fox Business', url: 'https://moxie.foxbusiness.com/google-publisher/latest.xml', category: 'business', lean: 'right' },
  { id: 'wash-examiner', name: 'Washington Examiner', url: 'https://www.washingtonexaminer.com/feed', category: 'politics', lean: 'right' },
  { id: 'national-review', name: 'National Review', url: 'https://www.nationalreview.com/feed/', category: 'politics', lean: 'right' },
  { id: 'daily-signal', name: 'The Daily Signal', url: 'https://www.dailysignal.com/feed/', category: 'politics', lean: 'right' },
  { id: 'daily-wire', name: 'The Daily Wire', url: 'https://www.dailywire.com/feeds/rss.xml', category: 'politics', lean: 'right' },
  { id: 'reason', name: 'Reason', url: 'https://reason.com/feed/', category: 'politics', lean: 'libertarian' },

  // Business, work and corporate America
  { id: 'cnbc', name: 'CNBC Top News', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', category: 'business', lean: 'center' },
  { id: 'nyt-your-money', name: 'NYT Your Money', url: 'https://rss.nytimes.com/services/xml/rss/nyt/YourMoney.xml', category: 'work', lean: 'center-left' },
  { id: 'marketwatch', name: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', category: 'business', lean: 'center' },
  { id: 'fortune', name: 'Fortune', url: 'https://fortune.com/feed/', category: 'business', lean: 'center' },
  { id: 'fast-company', name: 'Fast Company', url: 'https://www.fastcompany.com/latest/rss', category: 'work', lean: 'center' },
  { id: 'business-insider', name: 'Business Insider', url: 'https://feeds.businessinsider.com/custom/all', category: 'business', lean: 'center' },
  { id: 'hr-dive', name: 'HR Dive', url: 'https://www.hrdive.com/feeds/news/', category: 'work', lean: 'neutral' },
  { id: 'techcrunch', name: 'TechCrunch', url: 'https://techcrunch.com/feed/', category: 'tech', lean: 'center' },

  // Law, government and research
  { id: 'eeoc', name: 'EEOC newsroom', url: 'https://www.eeoc.gov/rss.xml', category: 'discrimination', lean: 'neutral' },
  { id: 'scotusblog', name: 'SCOTUSblog', url: 'https://www.scotusblog.com/feed/', category: 'law', lean: 'neutral' },
  { id: 'pew', name: 'Pew Research', url: 'https://www.pewresearch.org/feed/', category: 'general', lean: 'neutral' },
  { id: 'aei', name: 'AEI', url: 'https://www.aei.org/feed/', category: 'politics', lean: 'right' },
  { id: 'cato', name: 'Cato Institute', url: 'https://www.cato.org/rss/recent-opeds', category: 'politics', lean: 'libertarian' },

  // Immigration
  { id: 'gn-immigration', name: 'Google News: immigration policy', url: google('immigration policy'), category: 'immigration', lean: 'neutral' },
  { id: 'border-report', name: 'Border Report', url: 'https://www.borderreport.com/feed/', category: 'immigration', lean: 'neutral' },
  { id: 'documented', name: 'Documented', url: 'https://documentedny.com/feed/', category: 'immigration', lean: 'left' },

  // Identity, race, gender, disability
  { id: 'the-root', name: 'The Root', url: 'https://www.theroot.com/rss', category: 'identity', lean: 'left' },
  { id: 'capital-b', name: 'Capital B', url: 'https://capitalbnews.org/feed/', category: 'identity', lean: 'left' },
  { id: 'word-in-black', name: 'Word In Black', url: 'https://wordinblack.com/feed/', category: 'identity', lean: 'left' },
  { id: 'the-19th', name: 'The 19th', url: 'https://19thnews.org/feed/', category: 'identity', lean: 'left' },
  { id: 'asam-news', name: 'AsAm News', url: 'https://asamnews.com/feed/', category: 'identity', lean: 'neutral' },
  { id: 'advocate', name: 'The Advocate', url: 'https://www.advocate.com/rss.xml', category: 'identity', lean: 'left' },
  { id: 'disability-scoop', name: 'Disability Scoop', url: 'https://www.disabilityscoop.com/feed/', category: 'identity', lean: 'neutral' },
  { id: 'native-news', name: 'Native News Online', url: 'https://nativenewsonline.net/feed', category: 'identity', lean: 'neutral' },

  // Students
  { id: 'inside-higher-ed', name: 'Inside Higher Ed', url: 'https://www.insidehighered.com/rss.xml', category: 'students', lean: 'neutral' },

  // Google News searches for the workplace subjects mainstream feeds rarely carry (counted as one source)
  { id: 'gn-microaggressions', name: 'Google News: workplace microaggressions', url: google('workplace microaggressions', '30d'), category: 'discrimination', lean: 'neutral', freshDays: 30 },
  { id: 'gn-discrimination', name: 'Google News: workplace discrimination lawsuits', url: google('workplace discrimination lawsuit'), category: 'discrimination', lean: 'neutral' },
  { id: 'gn-dei', name: 'Google News: DEI rollbacks', url: google('DEI rollback'), category: 'discrimination', lean: 'neutral' },
  { id: 'gn-rto', name: 'Google News: return to office', url: google('"return to office"'), category: 'work', lean: 'neutral' },
  { id: 'gn-layoffs', name: 'Google News: layoffs', url: google('layoffs'), category: 'work', lean: 'neutral' },
  { id: 'gn-pay', name: 'Google News: pay transparency', url: google('pay transparency'), category: 'work', lean: 'neutral' },
  { id: 'gn-h1b', name: 'Google News: H-1B visas', url: google('H-1B visa'), category: 'immigration', lean: 'neutral' },
  { id: 'gn-latino-workers', name: 'Google News: Latino workers', url: google('Latino workers'), category: 'identity', lean: 'neutral' },
];
