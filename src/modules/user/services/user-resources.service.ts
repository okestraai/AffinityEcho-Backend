import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../../database/supabase.client';
import { getSafetyResources } from '../../../common/constants/safety-resources';

@Injectable()
export class UserResourcesService {
  constructor(@Optional() private readonly config?: ConfigService) {}

  getCrisisResources(countryCode?: string | null) {
    return {
      success: true,
      data: getSafetyResources(countryCode),
    };
  }

  // The resources for the member's own country.
  async getCrisisResourcesFor(userId: string) {
    let country: string | null = null;
    if (this.config) {
      const { data } = await supabaseAdmin(this.config)
        .from('user_profiles')
        .select('country_code')
        .eq('id', userId)
        .maybeSingle();
      country = data?.country_code ?? null;
    }
    return this.getCrisisResources(country);
  }

  getCommunityGuidelines() {
    return {
      success: true,
      data: {
        title: 'Community Guidelines',
        lastUpdated: '2024-12-01',
        introduction:
          'Welcome to our community. These guidelines help us maintain a safe, respectful, and inclusive environment for all members. By participating in our platform, you agree to follow these guidelines.',
        sections: [
          {
            id: 'respect',
            title: 'Respect & Inclusivity',
            icon: 'Heart',
            description: 'Treat all community members with dignity and respect',
            guidelines: [
              'Use inclusive language and avoid stereotypes',
              'Respect different perspectives, experiences, and backgrounds',
              'Address others by their preferred names and pronouns',
              "Avoid assumptions about someone's identity, role, or experience",
              'Celebrate diversity and learn from different viewpoints',
            ],
          },
          {
            id: 'safety',
            title: 'Safety & Privacy',
            icon: 'Shield',
            description: 'Protect yourself and others in our community',
            guidelines: [
              'Never share personal information of others without consent',
              'Respect the anonymity features of the platform',
              'Report any suspicious or threatening behavior immediately',
              'Do not screenshot or share private conversations',
              'Use strong passwords and protect your account',
            ],
          },
          {
            id: 'communication',
            title: 'Communication Standards',
            icon: 'MessageSquare',
            description: 'Maintain professional and constructive dialogue',
            guidelines: [
              'Keep discussions constructive and solution-oriented',
              'Provide specific, actionable feedback',
              'Avoid inflammatory or provocative language',
              'Listen actively and seek to understand before responding',
              'Use content warnings when discussing sensitive topics',
            ],
          },
          {
            id: 'prohibited',
            title: 'Prohibited Behavior',
            icon: 'XCircle',
            description: 'Actions that will result in immediate moderation',
            guidelines: [
              'Harassment, bullying, or intimidation of any kind',
              'Hate speech or discrimination based on protected characteristics',
              'Sharing explicit, violent, or disturbing content',
              'Spam, scams, or misleading information',
              'Impersonating other users or organizations',
              'Doxxing or sharing private information without consent',
              'Retaliation against users who report violations',
            ],
          },
          {
            id: 'mentorship',
            title: 'Mentorship Guidelines',
            icon: 'Users',
            description: 'Best practices for mentor-mentee relationships',
            guidelines: [
              'Set clear expectations and boundaries at the start',
              'Maintain professional relationships at all times',
              'Respect time commitments and communicate changes promptly',
              'Keep mentorship discussions confidential',
              'Provide honest, constructive guidance',
              'Report any inappropriate behavior in mentorship relationships',
            ],
          },
          {
            id: 'content',
            title: 'Content Guidelines',
            icon: 'FileText',
            description: 'Standards for posts, comments, and shared content',
            guidelines: [
              'Share accurate and truthful information',
              "Give proper attribution when sharing others' work or ideas",
              'Keep content relevant to the community and its purpose',
              'Use appropriate tags and categories for your posts',
              'Avoid excessive self-promotion or advertising',
            ],
          },
          {
            id: 'reporting',
            title: 'Reporting & Enforcement',
            icon: 'Flag',
            description:
              'How we handle violations and maintain community standards',
            guidelines: [
              'Report violations using the built-in reporting tools',
              'Reports are reviewed within 24-48 hours',
              'Violations may result in warnings, temporary bans, or permanent removal',
              'All reports are confidential - reporter identity is protected',
              'Appeals can be submitted within 30 days of any action taken',
              'Repeated violations will result in escalating consequences',
            ],
          },
        ],
        reportingInfo: {
          title: 'How to Report',
          description:
            'If you witness or experience any violation of these guidelines, please report it immediately.',
          methods: [
            {
              method: 'In-App Reporting',
              description: 'Use the flag icon on any post, comment, or message',
            },
            {
              method: 'Safety Team',
              description: 'Contact our safety team directly through the app',
            },
            {
              method: 'Emergency',
              description:
                'For immediate safety concerns, contact your local emergency number (911 in the US)',
            },
          ],
        },
        acknowledgment:
          'By using our platform, you acknowledge that you have read, understood, and agree to abide by these community guidelines. We reserve the right to update these guidelines as needed to maintain a safe and inclusive community.',
      },
    };
  }
}
