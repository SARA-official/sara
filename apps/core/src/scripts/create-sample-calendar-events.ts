/**
 * Create Sample Calendar Events
 *
 * This script creates diverse sample events for testing the calendar UI.
 * Run with: cd apps/core && npx tsx src/scripts/create-sample-calendar-events.ts
 */

import pg from 'pg';
import { env } from '../config/env';

const { Pool } = pg;

interface SampleEvent {
  title: string;
  description: string;
  start_time: Date;
  end_time: Date;
  all_day: boolean;
  location?: string;
  category?: string;
  color?: string;
  bg_color?: string;
  border_color?: string;
  state: 'busy' | 'free' | 'tentative';
  visibility: 'default' | 'public' | 'private';
  calendar_id: string;
  recurrence_rule?: string;
}

// Get today's date and create events around it
const today = new Date();
const startOfWeek = new Date(today);
startOfWeek.setDate(today.getDate() - today.getDay()); // Start of current week
startOfWeek.setHours(0, 0, 0, 0);

// Helper to add days
const addDays = (date: Date, days: number): Date => {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
};

// Helper to add hours
const addHours = (date: Date, hours: number): Date => {
  const result = new Date(date);
  result.setHours(result.getHours() + hours);
  return result;
};

// Sample events for current month
const sampleEvents: SampleEvent[] = [
  // Work meetings
  {
    title: 'Team Standup',
    description: 'Daily team standup meeting to discuss progress and blockers',
    start_time: addDays(addHours(startOfWeek, 9), 1), // Monday 9 AM
    end_time: addDays(addHours(startOfWeek, 9.5), 1),
    all_day: false,
    location: 'Conference Room A',
    category: 'work',
    color: '#3b82f6',
    bg_color: '#dbeafe',
    border_color: '#2563eb',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
  },
  {
    title: 'Client Meeting - ABC Corp',
    description: 'Quarterly review meeting with ABC Corp executives',
    start_time: addDays(addHours(startOfWeek, 14), 2), // Tuesday 2 PM
    end_time: addDays(addHours(startOfWeek, 15.5), 2),
    all_day: false,
    location: 'Zoom',
    category: 'meeting',
    color: '#f59e0b',
    bg_color: '#fef3c7',
    border_color: '#d97706',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },
  {
    title: 'Sprint Planning',
    description: 'Plan tasks for the upcoming sprint',
    start_time: addDays(addHours(startOfWeek, 10), 3), // Wednesday 10 AM
    end_time: addDays(addHours(startOfWeek, 12), 3),
    all_day: false,
    location: 'Conference Room B',
    category: 'work',
    color: '#3b82f6',
    bg_color: '#dbeafe',
    border_color: '#2563eb',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },
  {
    title: 'Code Review Session',
    description: 'Review PRs for the new feature branch',
    start_time: addDays(addHours(startOfWeek, 15), 3), // Wednesday 3 PM
    end_time: addDays(addHours(startOfWeek, 17), 3),
    all_day: false,
    location: 'Dev Team Area',
    category: 'work',
    color: '#3b82f6',
    bg_color: '#dbeafe',
    border_color: '#2563eb',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },

  // Personal events
  {
    title: 'Lunch Break',
    description: 'Lunch with team',
    start_time: addDays(addHours(startOfWeek, 12), 1), // Monday 12 PM
    end_time: addDays(addHours(startOfWeek, 13), 1),
    all_day: false,
    location: 'Cafeteria',
    category: 'personal',
    color: '#10b981',
    bg_color: '#d1fae5',
    border_color: '#059669',
    state: 'free',
    visibility: 'default',
    calendar_id: 'personal',
  },
  {
    title: 'Doctor Appointment',
    description: 'Annual checkup',
    start_time: addDays(addHours(startOfWeek, 16), 4), // Thursday 4 PM
    end_time: addDays(addHours(startOfWeek, 17), 4),
    all_day: false,
    location: 'City Medical Center',
    category: 'personal',
    color: '#10b981',
    bg_color: '#d1fae5',
    border_color: '#059669',
    state: 'busy',
    visibility: 'private',
    calendar_id: 'personal',
  },

  // Holidays
  {
    title: 'Team Building Day',
    description: 'Quarterly team building event',
    start_time: addDays(startOfWeek, 5), // Friday
    end_time: addDays(startOfWeek, 5),
    all_day: true,
    location: 'Adventure Park',
    category: 'holiday',
    color: '#ef4444',
    bg_color: '#fee2e2',
    border_color: '#dc2626',
    state: 'busy',
    visibility: 'public',
    calendar_id: 'holidays',
  },

  // All-day events
  {
    title: 'Company Anniversary',
    description: 'Celebrating 5 years of SARA!',
    start_time: addDays(startOfWeek, 15), // Next week
    end_time: addDays(startOfWeek, 15),
    all_day: true,
    category: 'holiday',
    color: '#ef4444',
    bg_color: '#fee2e2',
    border_color: '#dc2626',
    state: 'busy',
    visibility: 'public',
    calendar_id: 'holidays',
  },

  // Multi-day event
  {
    title: 'Team Retreat',
    description: 'Annual team retreat in the mountains',
    start_time: addDays(startOfWeek, 20),
    end_time: addDays(startOfWeek, 23),
    all_day: true,
    location: 'Mountain Resort',
    category: 'holiday',
    color: '#ef4444',
    bg_color: '#fee2e2',
    border_color: '#dc2626',
    state: 'busy',
    visibility: 'public',
    calendar_id: 'holidays',
  },

  // More meetings spread across the month
  {
    title: '1:1 with Manager',
    description: 'Weekly sync with manager',
    start_time: addDays(addHours(startOfWeek, 11), 2), // Tuesday 11 AM
    end_time: addDays(addHours(startOfWeek, 11.5), 2),
    all_day: false,
    location: 'Manager\'s Office',
    category: 'meeting',
    color: '#f59e0b',
    bg_color: '#fef3c7',
    border_color: '#d97706',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=TU',
  },
  {
    title: 'Design Review',
    description: 'Review new UI mockups for the calendar feature',
    start_time: addDays(addHours(startOfWeek, 14), 5), // Friday 2 PM
    end_time: addDays(addHours(startOfWeek, 15), 5),
    all_day: false,
    location: 'Design Studio',
    category: 'work',
    color: '#3b82f6',
    bg_color: '#dbeafe',
    border_color: '#2563eb',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },

  // Events for next week
  {
    title: 'Product Launch Meeting',
    description: 'Final preparations for product launch',
    start_time: addDays(addHours(startOfWeek, 10), 8), // Next Monday
    end_time: addDays(addHours(startOfWeek, 11.5), 8),
    all_day: false,
    location: 'Main Conference Room',
    category: 'meeting',
    color: '#f59e0b',
    bg_color: '#fef3c7',
    border_color: '#d97706',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },
  {
    title: 'Training: New Tech Stack',
    description: 'Introduction to the new technology stack',
    start_time: addDays(addHours(startOfWeek, 13), 9), // Next Tuesday
    end_time: addDays(addHours(startOfWeek, 16), 9),
    all_day: false,
    location: 'Training Room',
    category: 'work',
    color: '#3b82f6',
    bg_color: '#dbeafe',
    border_color: '#2563eb',
    state: 'busy',
    visibility: 'default',
    calendar_id: 'work',
  },

  // Personal events
  {
    title: 'Gym Session',
    description: 'Cardio and strength training',
    start_time: addDays(addHours(startOfWeek, 18), 1), // Monday 6 PM
    end_time: addDays(addHours(startOfWeek, 19.5), 1),
    all_day: false,
    location: 'Fitness Center',
    category: 'personal',
    color: '#10b981',
    bg_color: '#d1fae5',
    border_color: '#059669',
    state: 'busy',
    visibility: 'private',
    calendar_id: 'personal',
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
  },
  {
    title: 'Dentist Appointment',
    description: 'Regular dental checkup',
    start_time: addDays(addHours(startOfWeek, 10), 10), // Two weeks out
    end_time: addDays(addHours(startOfWeek, 11), 10),
    all_day: false,
    location: 'Dental Clinic',
    category: 'personal',
    color: '#10b981',
    bg_color: '#d1fae5',
    border_color: '#059669',
    state: 'tentative',
    visibility: 'private',
    calendar_id: 'personal',
  },
];

async function createSampleEvents() {
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
  });

  try {
    console.log('🚀 Starting sample calendar events creation...\n');

    // Get first tenant and user (adjust as needed)
    const tenantResult = await pool.query('SELECT id FROM tenant LIMIT 1');
    const userResult = await pool.query('SELECT id FROM user_profiles LIMIT 1');

    if (tenantResult.rows.length === 0) {
      throw new Error('No tenant found. Please create a tenant first.');
    }

    if (userResult.rows.length === 0) {
      throw new Error('No user found. Please create a user first.');
    }

    const tenantId = tenantResult.rows[0].id;
    const userId = userResult.rows[0].id;

    console.log(`📝 Using tenant: ${tenantId}`);
    console.log(`👤 Using user: ${userId}\n`);

    let createdCount = 0;
    let skippedCount = 0;

    for (const event of sampleEvents) {
      try {
        // Check if event already exists
        const existingCheck = await pool.query(
          `SELECT id FROM calendar_events
           WHERE tenant_id = $1
           AND title = $2
           AND start_time = $3`,
          [tenantId, event.title, event.start_time.toISOString()]
        );

        if (existingCheck.rows.length > 0) {
          console.log(`⏭️  Skipped duplicate: "${event.title}"`);
          skippedCount++;
          continue;
        }

        // Create event
        const result = await pool.query(
          `INSERT INTO calendar_events (
            tenant_id, user_id, provider_id, provider_event_id,
            title, description, start_time, end_time, all_day,
            location, category, color, bg_color, border_color,
            state, visibility, calendar_id, recurrence_rule,
            status, created_at, updated_at
          ) VALUES (
            $1, $2, 'sara', gen_random_uuid(),
            $3, $4, $5, $6, $7,
            $8, $9, $10, $11, $12,
            $13, $14, $15, $16,
            'confirmed', NOW(), NOW()
          ) RETURNING id, title`,
          [
            tenantId,
            userId,
            event.title,
            event.description,
            event.start_time.toISOString(),
            event.end_time.toISOString(),
            event.all_day,
            event.location || null,
            event.category || 'default',
            event.color || null,
            event.bg_color || null,
            event.border_color || null,
            event.state,
            event.visibility,
            event.calendar_id,
            event.recurrence_rule || null,
          ]
        );

        const createdEvent = result.rows[0];
        console.log(`✅ Created: "${createdEvent.title}" (${createdEvent.id})`);
        createdCount++;

      } catch (error: any) {
        console.error(`❌ Error creating event "${event.title}":`, error.message);
      }
    }

    console.log('\n' + '='.repeat(60));
    console.log('📊 Summary:');
    console.log(`   ✅ Created: ${createdCount} events`);
    console.log(`   ⏭️  Skipped: ${skippedCount} duplicates`);
    console.log(`   📅 Total: ${sampleEvents.length} events`);
    console.log('='.repeat(60));

    // Get total events in database
    const countResult = await pool.query(
      'SELECT COUNT(*) as count FROM calendar_events WHERE tenant_id = $1',
      [tenantId]
    );
    console.log(`\n📦 Total events in database: ${countResult.rows[0].count}\n`);

  } catch (error: any) {
    console.error('\n❌ Fatal error:', error.message);
    process.exit(1);
  } finally {
    await pool.end();
    console.log('👋 Database connection closed.\n');
  }
}

// Run the script
createSampleEvents().catch(console.error);
