/**
 * Seed Chat Data
 *
 * Creates sample chat threads and messages for testing the chat feature.
 * Run with: npm run db:seed-chat
 *
 * Usage:
 *   ts-node src/migrations/seed_chat_data.ts
 */

import { createClient } from '@supabase/supabase-js';
import * as dotenv from 'dotenv';

// Simple UUID generator
function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

// Load environment variables
dotenv.config({ path: '.env' });

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || ''
);

// Sample data - will be dynamically fetched or created
let SAMPLE_TENANT_ID = '00000000-0000-4000-8000-000000000001';

const sampleThreads = [
  {
    id: uuidv4(),
    tenant_id: SAMPLE_TENANT_ID,
    context_type: 'none',
    context_id: null,
    detected_entities: null,
    hat_id: null,
    current_mode: 'standard',
    title: 'General Conversation - Project Planning',
    is_archived: false,
  },
  {
    id: uuidv4(),
    tenant_id: SAMPLE_TENANT_ID,
    context_type: 'none',
    context_id: null,
    detected_entities: null,
    hat_id: null,
    current_mode: 'brainstorm',
    title: 'Brainstorming - Marketing Ideas',
    is_archived: false,
  },
  {
    id: uuidv4(),
    tenant_id: SAMPLE_TENANT_ID,
    context_type: 'none',
    context_id: null,
    detected_entities: null,
    hat_id: null,
    current_mode: 'research',
    title: 'Research - Competitor Analysis',
    is_archived: false,
  },
];

const sampleMessages: Array<{
  id: string;
  thread_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  reasoning_content?: string;
  used_snippets: any;
  sources: any;
}> = [];

// Messages for thread 1 (General - Project Planning)
const thread1Messages = [
  {
    role: 'user' as const,
    content: 'Help me plan a new product launch for Q2. What are the key milestones?',
  },
  {
    role: 'assistant' as const,
    content: `Here's a suggested timeline for your Q2 product launch:

## Pre-Launch Phase (Weeks 1-4)
**Week 1:** Finalize product features and specifications
**Week 2:** Create marketing materials and landing page
**Week 3:** Build email campaign and press release
**Week 4:** Beta testing with select customers

## Launch Week (Week 5-6)
**Week 5:** Soft launch to existing customers
**Week 6:** Public announcement and marketing push

## Post-Launch (Weeks 7-12)
**Week 7-8:** Monitor feedback and address issues
**Week 9-10:** Gather testimonials and case studies
**Week 11-12:** Plan feature updates based on feedback

Would you like me to elaborate on any of these phases?`,
    reasoning_content: 'The user is asking for project planning help. I should provide a structured timeline with clear phases and milestones. Q2 typically starts in April, so I should consider a 12-week timeline that allows for preparation, launch, and post-launch activities.',
  },
  {
    role: 'user' as const,
    content: 'That looks great. Can you suggest some KPIs to track for the launch?',
  },
  {
    role: 'assistant' as const,
    content: `Here are the key KPIs to track for your product launch:

## Product Metrics
- **Daily Active Users (DAU)** - Track engagement
- **User Retention Rate** - Measure stickiness (Day 1, 7, 30)
- **Feature Adoption** - Which features are used most
- **Time to First Value** - How quickly users see benefit

## Marketing Metrics
- **Conversion Rate** - Visitors to sign-ups
- **Cost Per Acquisition (CPA)** - Marketing efficiency
- **Email Open/Click Rates** - Campaign effectiveness
- **Website Traffic** - Organic vs paid sources

## Business Metrics
- **Monthly Recurring Revenue (MRR)** - If applicable
- **Customer Acquisition Cost (CAC)**
- **Customer Lifetime Value (CLV)**
- **Net Promoter Score (NPS)** - Customer satisfaction

I recommend setting baseline targets for each KPI before launch.`,
  },
];

// Messages for thread 2 (Brainstorming - Marketing Ideas)
const thread2Messages = [
  {
    role: 'user' as const,
    content: 'I need creative marketing ideas for a B2B SaaS product. Give me 5 unique approaches.',
  },
  {
    role: 'assistant' as const,
    content: `Here are 5 creative marketing approaches for your B2B SaaS product:

## 1. **"Anti-Marketing" Case Studies**
Create brutally honest case studies that show real challenges, not just successes. Share what didn't work and how you pivoted. B2B buyers appreciate authenticity.

## 2. **Interactive ROI Calculator**
Build a web-based calculator that lets prospects estimate their potential savings. Capture leads by requiring email to see detailed results.

## 3. **Co-Marketed Webinars with Complementary Tools**
Partner with non-competitive SaaS companies your target customers also use. Split the audience and provide integrated value.

## 4. **"Behind the Scenes" Content Series**
Document your product development process. Show how you build features, how customer support works, or how you handle bugs. Builds trust and humanizes your brand.

## 5. **Host "Office Hours" with Your Product Team**
Open Q&A sessions where prospects can ask your engineers or product managers anything. Positions your team as accessible experts.

Which of these resonates most with your brand? I can dive deeper into implementation.`,
    reasoning_content: 'User wants creative B2B SaaS marketing ideas. I should think beyond typical content marketing and suggest approaches that build trust, demonstrate value, and create genuine connections. Focus on authenticity, interactivity, and expertise demonstration.',
  },
  {
    role: 'user' as const,
    content: 'I love the ROI calculator idea. How should I structure it?',
  },
  {
    role: 'assistant' as const,
    content: `Here's how to structure an effective ROI calculator:

## Calculator Structure

### Input Section
- **Current State Metrics** (manual hours, error rates, etc.)
- **Pain Point Costs** (overtime, rework, missed opportunities)
- **Team Size** (to scale calculations)

### Results Display
- **Annual Savings** (prominent, large number)
- **ROI Timeline** (months to break-even)
- **Per-Employee Savings** (relatable metric)

### Lead Capture
- Require email before showing detailed breakdown
- Offer PDF export as incentive

## Best Practices

1. **Use Industry Benchmarks** - Pre-fill with reasonable defaults
2. **Visual Progress** - Show calculations happening live
3. **Comparable Metrics** - "This is equivalent to hiring X more people"
4. **Mobile Optimized** - Decision makers view on phones

## Promotion Ideas
- **Cold Email Outreach** - "Calculate your potential savings"
- **LinkedIn Ads** - Target job titles with specific pain points
- **Partner Content** - Let others embed on their sites

Want me to help draft the calculator formula or copy?`,
  },
];

// Messages for thread 3 (Research - Competitor Analysis)
const thread3Messages = [
  {
    role: 'user' as const,
    content: 'Research the top 3 competitors in project management tools. What are their strengths and weaknesses?',
  },
  {
    role: 'assistant' as const,
    content: `# Top 3 Project Management Tool Competitors

## 1. **Asana**
**Strengths:**
- Excellent user interface and user experience
- Strong automation capabilities
- Wide range of views (list, board, timeline, calendar)
- Robust integrations ecosystem
- Good free tier for small teams

**Weaknesses:**
- Can get expensive at scale
- Steeper learning curve for advanced features
- Limited reporting in lower tiers
- Performance can slow with large projects

## 2. **Monday.com**
**Strengths:**
- Highly visual and customizable dashboards
- Strong project templates gallery
- Good for non-technical users
- Excellent mobile app
- Automations are easy to set up

**Weaknesses:**
- Pricing grows quickly with features
- Can become cluttered with too many columns
- Limited advanced project management features
- Reporting capabilities are basic

## 3. **ClickUp**
**Strengths:**
- Very comprehensive feature set
- Highly customizable
- Competitive pricing for features offered
- Good for documentation + tasks in one place
- Active development and frequent updates

**Weaknesses:**
- Overwhelming for new users
- Performance issues with large workspaces
- Customer support response times
- Steep learning curve
- Some features feel incomplete

**Strategic Recommendations:**
- Focus on simplicity if competing with Asana
- Emphasize pricing transparency vs Monday.com
- Position as "powerful but simple" vs ClickUp's complexity

Would you like me to dive deeper into any specific competitor?`,
    reasoning_content: 'The user is asking for competitor research on project management tools. I should provide factual, balanced analysis of major players. Focus on actionable insights that could inform product strategy. Avoid marketing fluff - be objective about strengths and weaknesses.',
  },
];

// Build message arrays
sampleThreads.forEach((thread, index) => {
  let messages;
  if (index === 0) messages = thread1Messages;
  else if (index === 1) messages = thread2Messages;
  else messages = thread3Messages;

  messages.forEach((msg) => {
    sampleMessages.push({
      id: uuidv4(),
      thread_id: thread.id,
      role: msg.role,
      content: msg.content,
      reasoning_content: msg.reasoning_content,
      used_snippets: null,
      sources: null,
    });
  });
});

/**
 * Get or create a test tenant
 */
async function getOrCreateTestTenant(): Promise<string> {
  console.log('🔍 Checking for existing tenant...');

  // Try to find an existing tenant
  const { data: existingTenant, error: fetchError } = await supabase
    .from('tenant')
    .select('id')
    .limit(1)
    .single();

  if (existingTenant && existingTenant.id) {
    console.log(`✅ Found existing tenant: ${existingTenant.id}`);
    return existingTenant.id;
  }

  // Create a test tenant if none exists
  console.log('📝 Creating test tenant...');
  const { data: newTenant, error: createError } = await supabase
    .from('tenant')
    .insert({
      id: SAMPLE_TENANT_ID,
      name: 'Test Tenant',
      slug: 'test-tenant',
    })
    .select()
    .single();

  if (createError) {
    console.error('❌ Error creating tenant:', createError);
    throw createError;
  }

  console.log(`✅ Created tenant: ${newTenant?.id}`);
  return newTenant?.id || SAMPLE_TENANT_ID;
}

/**
 * Insert sample data
 */
async function seedChatData() {
  console.log('🌱 Seeding chat data...');

  try {
    // Get or create tenant first
    const tenantId = await getOrCreateTestTenant();

    // Update all thread data with the correct tenant_id
    const threadsWithTenant = sampleThreads.map(thread => ({
      ...thread,
      tenant_id: tenantId,
    }));
    // Insert threads
    console.log('📝 Inserting threads...');
    const { data: threadsData, error: threadsError } = await supabase
      .from('chat_threads')
      .insert(threadsWithTenant)
      .select();

    if (threadsError) {
      console.error('❌ Error inserting threads:', threadsError);
      throw threadsError;
    }

    console.log(`✅ Inserted ${threadsData?.length || 0} threads`);

    // Insert messages
    console.log('💬 Inserting messages...');
    const { data: messagesData, error: messagesError } = await supabase
      .from('chat_messages')
      .insert(sampleMessages)
      .select();

    if (messagesError) {
      console.error('❌ Error inserting messages:', messagesError);
      throw messagesError;
    }

    console.log(`✅ Inserted ${messagesData?.length || 0} messages`);

    // Verify
    const { data: verifyThreads } = await supabase
      .from('chat_threads')
      .select('*', { count: 'exact' });

    const { data: verifyMessages } = await supabase
      .from('chat_messages')
      .select('*', { count: 'exact' });

    console.log('\n📊 Summary:');
    console.log(`  - Total threads: ${verifyThreads?.length || 0}`);
    console.log(`  - Total messages: ${verifyMessages?.length || 0}`);
    console.log('\n✅ Seed completed successfully!');
  } catch (error) {
    console.error('❌ Seed failed:', error);
    process.exit(1);
  }
}

/**
 * Run seed
 */
seedChatData()
  .then(() => {
    console.log('\n🎉 All done!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('💥 Fatal error:', error);
    process.exit(1);
  });
