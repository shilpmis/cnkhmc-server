import ClassDayConfig from '#models/ClassDayConfig'
import { clearDayConfigCache, sameDayConfigIdsFor, weekConfigIdsFor } from '#services/day_config_cache'
import Classes from '#models/Classes'
import Divisions from '#models/Divisions'
import LabConfig from '#models/LabConfig'
import PeriodsConfig from '#models/PeriodsConfig'
import SchoolTimeTableConfig from '#models/SchoolTimeTableConfig'
import { CreateValidatorForClassDayConfig, CreateValidatorForLabConfig, CreateValidatorForPeriodConfig, CreateValidatorForSchoolTimeTableConfig, UpdateValidatorForClassDayConfig, UpdateValidatorForLabConfig, UpdateValidatorForPeriodConfig, UpdateValidatorForSchoolTimeTableConfig, ValidatorForCheckPeriodConfig, UpdateValidatorForPeriodConfigWeek, UpdateValidatorForSinglePeriodConfig } from '#validators/TimeTable'
import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import SubjectDivisionMaster from '#models/SubjectDivisionMaster'
import TimetableVersion from '#models/timetable_version'
// @ts-ignore
import PdfPrinterPkg from 'pdfmake/js/Printer.js'
const PdfPrinter = PdfPrinterPkg.default || PdfPrinterPkg
import fs from 'node:fs'
import path from 'node:path'
import SpacesService from '#services/SpacesService'
import { DateTime } from 'luxon'
import AcademicTerm from '#models/academic_term'
import { applyVersionToLive, listTerms, dateOnly, todayKey, parseVersionPeriods } from '#services/timetable_terms'
import StaffEnrollment from '#models/StaffEnrollment'
import {
  activityTypesBySubject,
  getNonLectureTemplatesForClass,
  allocateAcrossSpans,
  compareWithSyllabus,
  getClosedDates,
  getSessionRange,
  hoursStatus,
  WEEKDAYS,
  type AllocationPeriod,
  type AllocationSpan,
  getSubjectBySdm,
  getWorkingDayCounts,
  listCalendarClosures,
  normalizeYearLevel,
  requiredHoursForDivision,
  type WeekDay,
} from '#services/SyllabusHoursService'

const fonts = {
  Roboto: {
    normal: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Regular.ttf'),
    bold: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Medium.ttf'),
    italics: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Italic.ttf'),
    bolditalics: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-MediumItalic.ttf')
  }
}


interface TypeForPeriodsConfig {
  id?: number;
  class_day_config_id: number;
  division_id?: number | null;
  period_order: number;
  start_time: string;
  end_time: string;
  is_break: boolean;
  subjects_division_masters_id: number | null;
  staff_enrollment_id: number | null;
  lab_id: number | null;
  is_pt?: boolean;
  is_free_period: boolean;
  is_library?: boolean;
  is_seminar?: boolean;
  batch_name?: string | null;
}


export default class TimeTableController {
  /** Weekly timetable of a saved version, keyed by version id and last update, so unchanged snapshots are not re-read. */
  private static weekCache = new Map<string, { day: WeekDay; periods: AllocationPeriod[] }[]>()


  async getTeacherTimetable(ctx: HttpContext) {
    const user = ctx.auth.user!
    if (!user.staff_id) {
      return ctx.response.forbidden({ message: 'Only staff can access teacher timetable' })
    }

    const academic_session_id = ctx.request.input('academic_session_id')
    if (!academic_session_id) {
      return ctx.response.badRequest({ message: 'academic_session_id is required' })
    }

    // Find the staff enrollment for this session
    const staffEnrollment = await db.from('staff_enrollments')
      .where('staff_id', user.staff_id)
      // .where('academic_year', academic_session_id)
      .first()

    if (!staffEnrollment) {
      return ctx.response.notFound({ message: 'Staff enrollment not found for this session' })
    }

    // Fetch all periods assigned to this staff
    const periods = await PeriodsConfig.query()
      .where('staff_enrollment_id', staffEnrollment.id)
      .preload('lab')
      .preload('period_config_subject', (query) => {
        query.preload('subject')
      })
      .preload('period_config_class_day', (query) => {
        query.preload('class')
      })

    return ctx.response.json(periods)
  }

  async getTeacherAvailability(ctx: HttpContext) {
    const user = ctx.auth.user!
    if (!user.staff_id) {
      return ctx.response.forbidden({ message: 'Only staff can access teacher availability' })
    }

    const academic_session_id = ctx.request.input('academic_session_id')
    if (!academic_session_id) {
      return ctx.response.badRequest({ message: 'academic_session_id is required' })
    }

    // Days the academic calendar has closed, so the teacher dashboard can stop logging on them. An entry
    // for "All" closes everybody; one for a year level closes only that level's classes.
    const closures = await listCalendarClosures(Number(academic_session_id))
    const today = DateTime.now().toISODate()
    const todayClosure = closures.find((c) => c.date === today && c.level === 'All')

    return ctx.response.json({
      projectedAvailablePeriods: {},
      todayIsHoliday: Boolean(todayClosure),
      todayHolidayTitle: todayClosure?.title ?? null,
      closures,
    })
  }

  async getSchoolTimeTableConfig(ctx: HttpContext) {
    try {
      let academic_session_id =
        ctx.params.academic_year ||
        ctx.params.academic_session_id ||
        ctx.request.input('academic_year') ||
        ctx.request.input('academic_session_id');

      if (!academic_session_id) {
        return ctx.response.ok(null)
      }
      
      let school_timetable_config = await SchoolTimeTableConfig
        .query()
        .preload('lab_config')
        .preload('class_day_config', (query) => {
          query.preload('period_config')
        })
        .where('academic_year', Number(academic_session_id))
        .first()

      if (!school_timetable_config) {
        return ctx.response.ok(null)
      }

      return ctx.response.json(school_timetable_config)
    } catch (error) {
      console.error('Error fetching school timetable config:', error)
      return ctx.response.ok(null)
    }
  }

  async createSchoolTimeTableConfig(ctx: HttpContext) {

    let payload = await CreateValidatorForSchoolTimeTableConfig.validate(ctx.request.all())

    try {
      const { academic_session_id, ...restPayload } = payload
      
      const configData = {
        ...restPayload,
        academic_year: restPayload.academic_year || academic_session_id
      }
      
      let school_timetable_config = await SchoolTimeTableConfig.create(configData);
      return ctx.response.status(201).json(school_timetable_config)
    } catch (error) {
      console.log(error)
      return ctx.response.badRequest({ message: 'Error creating school time table config' })
    }

  }

  async updateSchoolTimeTableConfig(ctx: HttpContext) {
    const id = ctx.params.id;
    const { academic_session_id } = ctx.request.all();
    const payload = await UpdateValidatorForSchoolTimeTableConfig.validate(ctx.request.all());

    let school_timetable_config = null;
    if (id) {
      school_timetable_config = await SchoolTimeTableConfig.find(id);
    } else if (academic_session_id) {
      school_timetable_config = await SchoolTimeTableConfig
        .query()
        .where('academic_year', academic_session_id as number)
        .first();
    }

    if (!school_timetable_config) {
      return ctx.response.notFound({ message: 'School Time Table Config not found' });
    }

    // Check if any day configs exist for this timetable config
    const existingDayConfigs = await ClassDayConfig
      .query()
      .where('school_timetable_config_id', school_timetable_config.id);

    // Only check if field exists in payload and day configs exist
    if (
      payload.max_periods_per_day !== undefined &&
      existingDayConfigs.length > 0 &&
      payload.max_periods_per_day < school_timetable_config.max_periods_per_day
    ) {
      return ctx.response.badRequest({
        message: 'Cannot reduce max_periods_per_day because day configs exist. Please delete all day configs before making this change.'
      });
    }

    if (
      payload.allowed_period_durations !== undefined &&
      existingDayConfigs.length > 0
    ) {
      return ctx.response.badRequest({
        message: 'Cannot update allowed_period_durations because day configs exist. Please delete all day configs before making this change.'
      });
    }

    // We allow enabling labs even if day configs exist, 
    // as it doesn't necessarily break existing structures, just allows new slot types.
    // However, disabling it might be problematic if labs are already used in periods.
    if (
      payload.lab_enabled === false &&
      existingDayConfigs.length > 0
    ) {
      // Check if any periods are using labs
      const labPeriods = await db.from('periods_config')
        .whereIn('class_day_config_id', existingDayConfigs.map(c => c.id))
        .whereNotNull('lab_id')
        .first();

      if (labPeriods) {
        return ctx.response.badRequest({
          message: 'Cannot disable lab_enabled because there are periods already assigned to labs. Please remove those assignments first.'
        });
      }
    }

    if (
      payload.pt_enabled === false &&
      existingDayConfigs.length > 0
    ) {
       // Check if any periods are marked as PT
       const ptPeriods = await db.from('periods_config')
       .whereIn('class_day_config_id', existingDayConfigs.map(c => c.id))
       .where('is_pt', true)
       .first();

     if (ptPeriods) {
       return ctx.response.badRequest({
         message: 'Cannot disable pt_enabled because there are periods already marked as PT. Please remove those assignments first.'
       });
     }
    }

    if (
      payload.period_gap_duration !== undefined &&
      existingDayConfigs.length > 0
    ) {
      return ctx.response.badRequest({
        message: 'Cannot update period_gap_duration because day configs exist. Please delete all day configs before making this change.'
      });
    }

    // Update the config
    school_timetable_config.merge({ ...payload });
    await school_timetable_config.save();

    return ctx.response.ok(school_timetable_config);
  }


  async createLabConfig(ctx: HttpContext) {
    let { school_timetable_config_id, ...payload } = await CreateValidatorForLabConfig.validate(ctx.request.all())

    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('id', school_timetable_config_id)
      .first()

    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' })
    }

    let trx = await db.transaction()
    try {
      let res: LabConfig[] = []
      for (let i = 0; i < payload.labs.length; i++) {
        let lab = payload.labs[i]
        let checl_lab_config = await LabConfig.query().where('school_timetable_config_id', school_timetable_config_id).andWhere('name', lab.name).first()
        if (checl_lab_config) {
          return ctx.response.badRequest({ message: `Lab with name ${lab.name} already exists` })
        }
        let lab_config = await LabConfig.create({ ...lab, school_timetable_config_id, type: 'other' }, { client: trx });
        res.push(lab_config)
      }
      await trx.commit()
      return ctx.response.status(201).json(res)
    } catch (error) {
      await trx.rollback()
      console.log(error)
      return ctx.response.badRequest({ message: 'Error creating lab config' })
    }

  }

  async updateLabConfig(ctx: HttpContext) {
    const lab_id = ctx.params.lab_id || ctx.request.input('lab_id');
    const payload = await UpdateValidatorForLabConfig.validate(ctx.request.all());

    if (!lab_id) {
      return ctx.response.badRequest({ message: 'lab_id is required' });
    }

    const labConfig = await LabConfig.query().where('id', lab_id).first();
    if (!labConfig) {
      return ctx.response.notFound({ message: 'Lab config not found' });
    }

    // If reducing max_capacity, check for conflicts
    if (
      payload.max_capacity &&
      payload.max_capacity < labConfig.max_capacity
    ) {
      // Find all periods for this lab, grouped by day and time slot
      const periods = await PeriodsConfig.query()
        .where('lab_id', lab_id)
        .select('class_day_config_id', 'start_time', 'end_time');

      // Group by day and time slot
      const slotMap: Record<string, number> = {};
      for (const period of periods) {
        const key = `${period.class_day_config_id}_${period.start_time}_${period.end_time}`;
        slotMap[key] = (slotMap[key] || 0) + 1;
      }

      // If any slot exceeds the new max_capacity, block update
      const exceeds = Object.values(slotMap).some((count) => count > payload.max_capacity!);
      if (exceeds) {
        return ctx.response.badRequest({
          message:
            'Cannot reduce max_capacity. There are already more periods scheduled concurrently than the new capacity allows. Please update or delete conflicting periods first.',
        });
      }
    }

    labConfig.merge(payload);
    await labConfig.save();

    return ctx.response.ok(labConfig);
  }

  async deleteLabConfig(ctx: HttpContext) {
    const lab_id = ctx.params.lab_id || ctx.request.input('lab_id');

    if (!lab_id) {
      return ctx.response.badRequest({ message: 'lab_id is required' });
    }

    const labConfig = await LabConfig.query().where('id', lab_id).first();
    if (!labConfig) {
      return ctx.response.notFound({ message: 'Lab config not found' });
    }

    const trx = await db.transaction();
    try {
      // Unlink any periods currently referencing this lab
      await PeriodsConfig.query({ client: trx })
        .where('lab_id', lab_id)
        .update({ lab_id: null });

      await labConfig.useTransaction(trx).delete();
      await trx.commit();

      return ctx.response.ok({ message: 'Lab config deleted successfully' });
    } catch (error) {
      await trx.rollback();
      throw error;
    }
  }


  async createClassDayConfig(ctx: HttpContext) {
    let payload = await CreateValidatorForClassDayConfig.validate(ctx.request.all())

    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('id', payload.school_timetable_config_id)
      .first()

    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' })
    }

    try {
      let class_day_config = await ClassDayConfig.create({
        ...payload
      })
      clearDayConfigCache()
      return ctx.response.status(201).json(class_day_config)
    } catch (error) {
      console.log(error)
      return ctx.response.badRequest({ message: 'Error creating class day config' })
    }
  }

   async updateClassDayConfig(ctx: HttpContext) {
    const { class_day_config_id } = ctx.params;
    try {
      const payload = await UpdateValidatorForClassDayConfig.validate(ctx.request.all());
      
      const classDayConfig = await ClassDayConfig.query().where('id', class_day_config_id).first();
      if (!classDayConfig) {
        return ctx.response.notFound({ message: 'Class Day Config not found' });
      }

      // Check if any periods exist for this class_day_config (i.e., timetable already created for any division)
      const existingPeriods = await PeriodsConfig.query()
        .where('class_day_config_id', class_day_config_id)
        .first();

      // If critical fields are being changed and periods exist, block update
      if (
        existingPeriods &&
        (
          payload.allowed_durations !== undefined ||
          payload.max_consecutive_periods !== undefined ||
          payload.day_start_time !== undefined ||
          payload.day_end_time !== undefined
        )
      ) {
        return ctx.response.badRequest({
          message: 'Cannot update allowed_durations, max_consecutive_periods, day_start_time, or day_end_time because timetable already exists for this day. Please delete all periods for this day before making this change.'
        });
      }

      // Update the config
      classDayConfig.merge({
        ...payload,
      });
      await classDayConfig.save();

      return ctx.response.ok(classDayConfig);
    } catch (error) {
      console.log('Error updating class day config:', error);
      if (error.messages) {
        console.log('Validation errors:', error.messages);
      }
      return ctx.response.badRequest({ 
        message: 'Error updating class day config', 
        errors: error.messages || error.message 
      });
    }
  }

  // async deleteClassConfigForWeek(ctx: HttpContext) {

  // }

  async fetchTimeTableForDivision(ctx: HttpContext) {
    let { division_id } = ctx.params
    let academic_session_id = ctx.request.input('academic_session') || ctx.request.input('academic_session_id') || ctx.params.academic_year || ctx.params.academic_session_id;
    console.log(`Fetching timetable for division: ${division_id}, session: ${academic_session_id}`);

    let division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' })
    }

    let cls = await Classes.query().where('id', division.class_id).andWhere('school_id', ctx.auth.user!.school_id as number).first();

    if (!cls) {
      return ctx.response.badRequest({ message: 'Class not found for provided Division' })
    }
    console.log(`Found class: ${cls.id} for division: ${division_id}`);

    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('academic_year', Number(academic_session_id))
      .preload('lab_config')
      .preload('class_day_config', (class_query) => {
        class_query.preload('period_config', (query) => {
          query.where('division_id', division_id)
            .preload('period_config_subject', (sq) => sq.preload('subject'))
            .preload('period_config_class_day', (cq) => cq.preload('class'))
            .preload('staff_enrollment', (seq) => seq.preload('staff'))
        })
        class_query.where('class_id', cls.id)
      })
      .first()

    if (!school_timetable_config) {
      console.log(`SchoolTimeTableConfig NOT FOUND for session: ${academic_session_id}`);
      return ctx.response.notFound({ 
        message: `School Time Table Config not found for academic session ID: ${academic_session_id}`,
        session_id: academic_session_id 
      })
    }

    const configuredClasses = await db.from('class_day_config')
      .where('school_timetable_config_id', school_timetable_config.id)
      .distinct('class_id');
    
    console.log(`Found SchoolTimeTableConfig: ${school_timetable_config.id}, class_day_config count: ${school_timetable_config.class_day_config?.length || 0}`);
    console.log(`Requested Class ID: ${cls.id}, Configured Class IDs: ${configuredClasses.map(c => c.class_id).join(', ')}`);
    console.log(`Class Day Config details: ${JSON.stringify(school_timetable_config.class_day_config.map(c => ({ id: c.id, class_id: c.class_id, day: c.day } )))}`);

    // A term's timetable is its own saved copy: show that instead of the live timetable
    const termId = Number(ctx.request.input('term_id')) || null
    if (termId) {
      const version = await TimetableVersion.query()
        .where('division_id', Number(division_id))
        .andWhere('academic_year', Number(academic_session_id))
        .andWhere('term_id', termId)
        .first()
      if (version) {
        const periods = parseVersionPeriods(version)
        const json: any = school_timetable_config.toJSON()
        const dayIdByName = new Map<string, number>((json.class_day_config || []).map((d: any) => [d.day, Number(d.id)]))
        for (const day of json.class_day_config || []) {
          const { period_config: _live, ...dayWithoutPeriods } = day
          day.period_config = periods
            .filter((p) => Number(p.class_day_config_id ?? dayIdByName.get(p.day)) === Number(day.id))
            .map((p) => ({
              ...p,
              division_id: Number(division_id),
              period_config_class_day: { ...dayWithoutPeriods, class: cls.toJSON() },
            }))
        }
        return ctx.response.json(json)
      }
    }

    return ctx.response.json(school_timetable_config)
  }

  async createTimeTableForDivisionForADay(ctx: HttpContext) {
    let { division_id, class_day_config_id, periods } = await CreateValidatorForPeriodConfig.validate(ctx.request.all());

    // check if class_day_config_id is valid
    let class_day_config = await ClassDayConfig
      .query()
      .where('id', class_day_config_id)
      .first()

    if (!class_day_config) {
      return ctx.response.badRequest({ message: 'Class Day Config not found' })
    }

    // check school_timetable_config_id 
    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('id', class_day_config.school_timetable_config_id)
      .first()

    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' })
    }

    // check if division_id is valid
    if (!division_id) {
      return ctx.response.badRequest({ message: 'Division ID is required' })
    }

    let division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' })
    }

    if (division.class_id != class_day_config.class_id) {
      return ctx.response.badRequest({ message: 'Class id in class day config does not match with division class id' })
    }

    let trx = await db.transaction()
    let res: PeriodsConfig[] = []
    try {
      let check_period_config = await PeriodsConfig
        .query()
        .where('class_day_config_id', class_day_config_id)
        .andWhere('division_id', division_id)
        .first()
      if (check_period_config) {
        return ctx.response.badRequest({ message: `Periods for day ${class_day_config.day} already exists configured` })
      }

      for (let i = 0; i < periods.length; i++) {
        let period = periods[i]

        let period_config = await PeriodsConfig.create({
          class_day_config_id: class_day_config_id,
          division_id: division_id,
          period_order: period.period_order,
          start_time: period.start_time,
          end_time: period.end_time,
          is_break: period.is_break,
          subjects_division_masters_id: period.subjects_division_masters_id,
          staff_enrollment_id: period.staff_enrollment_id,
          lab_id: period.lab_id,
          is_pt: period.is_pt || false,
          is_free_period: period.is_free_period,
          is_library: period.is_library || false,
          is_seminar: period.is_seminar || false,
        }, { client: trx })
        res.push(period_config)
      }
      await trx.commit()
      await this.syncActiveVersion(Number(division_id), Number(school_timetable_config.academic_year))
      return ctx.response.status(201).json(res)
    } catch (error) {
      await trx.rollback()
      console.log(error)
      return ctx.response.badRequest({ message: 'Error creating class day config' })
    }
  }

  async updateTimeTableForDivisionForADay(ctx: HttpContext) {
    let { division_id, class_day_config_id, periods } = await UpdateValidatorForPeriodConfig.validate(ctx.request.all());

    // check if class_day_config_id is valid
    let class_day_config = await ClassDayConfig
      .query()
      .where('id', class_day_config_id)
      .first()

    if (!class_day_config) {
      return ctx.response.badRequest({ message: 'Class Day Config not found' })
    }

    // check school_timetable_config_id 
    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('id', class_day_config.school_timetable_config_id)
      .first()

    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' })
    }

    // check if division_id is valid
    if (!division_id) {
      return ctx.response.badRequest({ message: 'Division ID is required' })
    }

    let division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' })
    }

    if (division.class_id != class_day_config.class_id) {
      return ctx.response.badRequest({ message: 'Class id in class day config does not match with division class id' })
    }

    let trx = await db.transaction()
    let res: PeriodsConfig[] = []
    try {
      for (let i = 0; i < periods.length; i++) {
        let period = periods[i]
        let check_period_config = null
        if (period.id) {
          check_period_config = await PeriodsConfig
            .query()
            .where('id', period.id)
            .andWhere('division_id', division_id)
            .andWhere('class_day_config_id', class_day_config_id)
            .useTransaction(trx)
            .first()
        } else {
          // If no ID, we check if there is an existing period with this order that HAS NO batch name?
          // Actually, if we are adding a batch, it won't have an ID.
          // Let's just create a new one.
          check_period_config = null
        }

        if (!check_period_config) {
          check_period_config = new PeriodsConfig()
          check_period_config.division_id = division_id
          check_period_config.class_day_config_id = class_day_config_id
          check_period_config.period_order = period.period_order
        }

        let payload_to_update: any = {
          period_order: period.period_order
        }


        if (period.start_time) {
          payload_to_update.start_time = period.start_time
          payload_to_update.end_time = period.end_time
        }

        // Handle null values correctly
        if (period.subjects_division_masters_id !== undefined) payload_to_update.subjects_division_masters_id = period.subjects_division_masters_id
        if (period.staff_enrollment_id !== undefined) payload_to_update.staff_enrollment_id = period.staff_enrollment_id
        if (period.lab_id !== undefined) payload_to_update.lab_id = period.lab_id
        if (period.is_pt !== undefined) payload_to_update.is_pt = period.is_pt
        if (period.is_free_period !== undefined) payload_to_update.is_free_period = period.is_free_period
        if (period.is_library !== undefined) payload_to_update.is_library = period.is_library
        if (period.is_seminar !== undefined) payload_to_update.is_seminar = period.is_seminar
        if (period.batch_name !== undefined) payload_to_update.batch_name = period.batch_name
        
        if (period.is_break !== undefined) {
          payload_to_update.is_break = period.is_break
          if (period.is_break) {
            payload_to_update.subjects_division_masters_id = null
            payload_to_update.staff_enrollment_id = null
            payload_to_update.lab_id = null
            payload_to_update.is_pt = false
            payload_to_update.is_free_period = false
            payload_to_update.is_library = false
            payload_to_update.is_seminar = false
            payload_to_update.batch_name = null
          }
        }

        // Merge to check availability before saving
        const mergedPeriod = { ...check_period_config.toJSON(), ...payload_to_update } as TypeForPeriodsConfig;

        // Validation checks
        if (!mergedPeriod.is_break && !mergedPeriod.is_pt && !mergedPeriod.is_free_period && !mergedPeriod.is_library && !mergedPeriod.is_seminar) {
          if (mergedPeriod.staff_enrollment_id) {
            const teacher_available = await this.checkTeacherAvailability(mergedPeriod, class_day_config, school_timetable_config)
            if (!teacher_available.result) {
              await trx.rollback()
              return ctx.response.badRequest({ message: `Period ${i+1}: ${teacher_available.message}` })
            }
          }

          if (mergedPeriod.lab_id) {
            const lab_available = await this.checklabAvailability(mergedPeriod, class_day_config, school_timetable_config)
            if (!lab_available.result) {
              await trx.rollback()
              return ctx.response.badRequest({ message: `Period ${i+1}: ${lab_available.message}` })
            }
          }
        }

        check_period_config.merge(payload_to_update);
        await check_period_config.useTransaction(trx).save()
        res.push(check_period_config)
      }
      await trx.commit()
      await this.syncActiveVersion(Number(division_id), Number(school_timetable_config.academic_year))
      return ctx.response.status(200).json(res)
    } catch (error) {
      await trx.rollback()
      console.error('Update error:', error)
      return ctx.response.badRequest({ message: 'Error updating timetable: ' + (error.message || 'Unknown error') })
    }


  }


  async updateTimeTableForDivisionForWeek(ctx: HttpContext) {
    let { division_id, days } = await UpdateValidatorForPeriodConfigWeek.validate(ctx.request.all());

    // Basic division validation
    if (!division_id) {
      return ctx.response.badRequest({ message: 'Division ID is required' })
    }

    let division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' })
    }

    // The session this week belongs to (also used to keep the active version in step after the save)
    const firstDayConfig = days.length
      ? await ClassDayConfig.query().where('id', days[0].class_day_config_id).first()
      : null
    const timetableConfig = firstDayConfig
      ? await SchoolTimeTableConfig.query().where('id', firstDayConfig.school_timetable_config_id).first()
      : null

    let trx = await db.transaction()
    let res: PeriodsConfig[] = []

    try {
      for (const day of days) {
        const { class_day_config_id, periods } = day;

        let class_day_config = await ClassDayConfig
          .query()
          .where('id', class_day_config_id)
          .useTransaction(trx)
          .first()

        if (!class_day_config) {
          await trx.rollback();
          return ctx.response.badRequest({ message: `Class Day Config ${class_day_config_id} not found` })
        }
        
        let school_timetable_config = await SchoolTimeTableConfig
          .query()
          .where('id', class_day_config.school_timetable_config_id)
          .useTransaction(trx)
          .first()
          
        if (!school_timetable_config) {
          await trx.rollback();
          return ctx.response.badRequest({ message: 'School Time Table Config not found' })
        }

        const incomingPeriodIds = periods.map(p => p.id).filter((id): id is number => id !== undefined);
        if (incomingPeriodIds.length > 0) {
            await PeriodsConfig.query()
              .where('division_id', division_id)
              .andWhere('class_day_config_id', class_day_config_id)
              .whereNotIn('id', incomingPeriodIds)
              .useTransaction(trx)
              .delete();
        } else {
             await PeriodsConfig.query()
              .where('division_id', division_id)
              .andWhere('class_day_config_id', class_day_config_id)
              .useTransaction(trx)
              .delete();
        }

        for (let i = 0; i < periods.length; i++) {
          let period = periods[i]
          let check_period_config = null
          if (period.id) {
            check_period_config = await PeriodsConfig
              .query()
              .where('id', period.id)
              .andWhere('division_id', division_id)
              .andWhere('class_day_config_id', class_day_config_id)
              .useTransaction(trx)
              .first()
          } else {
            check_period_config = null
          }

          if (!check_period_config) {
            check_period_config = new PeriodsConfig()
            check_period_config.division_id = division_id
            check_period_config.class_day_config_id = class_day_config_id
            check_period_config.period_order = period.period_order
          }

          let payload_to_update: any = {
            period_order: period.period_order
          }

          if (period.start_time) {
            payload_to_update.start_time = period.start_time
            payload_to_update.end_time = period.end_time
          }

          if (period.subjects_division_masters_id !== undefined) payload_to_update.subjects_division_masters_id = period.subjects_division_masters_id
          if (period.staff_enrollment_id !== undefined) payload_to_update.staff_enrollment_id = period.staff_enrollment_id
          if (period.lab_id !== undefined) payload_to_update.lab_id = period.lab_id
          if (period.is_pt !== undefined) payload_to_update.is_pt = period.is_pt
          if (period.is_free_period !== undefined) payload_to_update.is_free_period = period.is_free_period
          if (period.is_library !== undefined) payload_to_update.is_library = period.is_library
          if (period.is_seminar !== undefined) payload_to_update.is_seminar = period.is_seminar
          if (period.batch_name !== undefined) payload_to_update.batch_name = period.batch_name
          
          if (period.is_break !== undefined) {
            payload_to_update.is_break = period.is_break
            if (period.is_break) {
              payload_to_update.subjects_division_masters_id = null
              payload_to_update.staff_enrollment_id = null
              payload_to_update.lab_id = null
              payload_to_update.is_pt = false
              payload_to_update.is_free_period = false
              payload_to_update.is_library = false
              payload_to_update.is_seminar = false
              payload_to_update.batch_name = null
            }
          }

          const mergedPeriod = { ...check_period_config.toJSON(), ...payload_to_update } as TypeForPeriodsConfig;

          if (!mergedPeriod.is_break && !mergedPeriod.is_pt && !mergedPeriod.is_free_period && !mergedPeriod.is_library && !mergedPeriod.is_seminar) {
            if (mergedPeriod.staff_enrollment_id) {
              const teacher_available = await this.checkTeacherAvailability(mergedPeriod, class_day_config, school_timetable_config)
              if (!teacher_available.result) {
                await trx.rollback()
                return ctx.response.badRequest({ message: `Day ${class_day_config.day} Period ${i+1}: ${teacher_available.message}` })
              }
            }

            if (mergedPeriod.lab_id) {
              const lab_available = await this.checklabAvailability(mergedPeriod, class_day_config, school_timetable_config)
              if (!lab_available.result) {
                await trx.rollback()
                return ctx.response.badRequest({ message: `Day ${class_day_config.day} Period ${i+1}: ${lab_available.message}` })
              }
            }
          }

          check_period_config.merge(payload_to_update);
          await check_period_config.useTransaction(trx).save()
          res.push(check_period_config)
        }
      }
      
      await trx.commit()
      if (timetableConfig) {
        await this.syncActiveVersion(Number(division_id), Number(timetableConfig.academic_year))
      }
      return ctx.response.status(200).json(res)
    } catch (error) {
      await trx.rollback()
      console.error('Update week timetable error:', error)
      return ctx.response.badRequest({ message: 'Error updating week timetable: ' + (error.message || 'Unknown error') })
    }
  }


  async deleteTimeTableForDivision(ctx: HttpContext) {
    let division_id = ctx.params.division_id;
    let school_timetable_config_id = ctx.params.school_timetable_config_id;
    
    console.log(`Deleting timetable for Division ID: ${division_id}, Config ID: ${school_timetable_config_id}`);

    let division = await Divisions.query()
      .where('id', division_id)
      .first()

    if (!division) {
      console.log('Division not found during deletion');
      return ctx.response.badRequest({ message: 'Division not found' })
    }

    let clas = await Classes
    .query()
    .where('id', division.class_id)
    .andWhere('school_id', ctx.auth.user!.school_id as number)
    .first();

    if(!clas){
      console.log('Class not found for this division during deletion');
      return ctx.response.badRequest({ message: 'Class not found for this division' })
    }

    let class_day_configs = await ClassDayConfig
      .query()
      .where('class_id', division.class_id)
      .andWhere('school_timetable_config_id', school_timetable_config_id);

    console.log(`Found ${class_day_configs.length} class day configs to clear periods for`);

    let remove_periods = 0;
    if (class_day_configs.length > 0) {
      const result = await PeriodsConfig.query()
        .where('division_id', division_id)
        .whereIn('class_day_config_id', class_day_configs.map(c => c.id))
        .delete();
      remove_periods = Number(result[0] || result || 0);
    }

    console.log(`Removed ${remove_periods} periods`);

    return ctx.response.status(200).json({
      message: 'Time table for division deleted successfully',
      removed_periods: remove_periods
    })
  }

  async deleteAllPeriodsForClassDayConfig(ctx: HttpContext) {
    const { class_day_config_id } = ctx.params;
    
    const classDayConfig = await ClassDayConfig.query().where('id', class_day_config_id).first();
    if (!classDayConfig) {
      return ctx.response.notFound({ message: 'Class Day Config not found' });
    }

    // Security check: Ensure the config belongs to the user's school
    const schoolConfig = await SchoolTimeTableConfig.query()
      .where('id', classDayConfig.school_timetable_config_id)
      .first();
    
    if (!schoolConfig) {
       return ctx.response.notFound({ message: 'School Time Table Config not found' });
    }

    const removedCount = await PeriodsConfig.query()
      .where('class_day_config_id', class_day_config_id)
      .delete();

    return ctx.response.ok({
      message: 'All periods for this day have been deleted across all divisions',
      removed_count: removedCount
    });
  }

  async updateSinglePeriod(ctx: HttpContext) {
    const period_id = ctx.params.period_id || ctx.params.id;
    const payload = await UpdateValidatorForSinglePeriodConfig.validate(ctx.request.all());

    const period = await PeriodsConfig.find(period_id);
    if (!period) {
      return ctx.response.notFound({ message: 'Period not found' });
    }

    const class_day_config = await ClassDayConfig.find(period.class_day_config_id);
    if (!class_day_config) {
      return ctx.response.badRequest({ message: 'Associated Class Day Config not found' });
    }

    const school_timetable_config = await SchoolTimeTableConfig.find(class_day_config.school_timetable_config_id);
    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' });
    }

    let payload_to_update: any = {};
    if (payload.period_order !== undefined) payload_to_update.period_order = payload.period_order;
    if (payload.start_time !== undefined) payload_to_update.start_time = payload.start_time;
    if (payload.end_time !== undefined) payload_to_update.end_time = payload.end_time;
    if (payload.subjects_division_masters_id !== undefined) payload_to_update.subjects_division_masters_id = payload.subjects_division_masters_id;
    if (payload.staff_enrollment_id !== undefined) payload_to_update.staff_enrollment_id = payload.staff_enrollment_id;
    if (payload.lab_id !== undefined) payload_to_update.lab_id = payload.lab_id;
    if (payload.is_pt !== undefined) payload_to_update.is_pt = payload.is_pt;
    if (payload.is_free_period !== undefined) payload_to_update.is_free_period = payload.is_free_period;
    if (payload.is_library !== undefined) payload_to_update.is_library = payload.is_library;
    if (payload.is_seminar !== undefined) payload_to_update.is_seminar = payload.is_seminar;
    if (payload.batch_name !== undefined) payload_to_update.batch_name = payload.batch_name;

    if (payload.is_break !== undefined) {
      payload_to_update.is_break = payload.is_break;
      if (payload.is_break) {
        payload_to_update.subjects_division_masters_id = null;
        payload_to_update.staff_enrollment_id = null;
        payload_to_update.lab_id = null;
        payload_to_update.is_pt = false;
        payload_to_update.is_free_period = false;
        payload_to_update.is_library = false;
        payload_to_update.is_seminar = false;
        payload_to_update.batch_name = null;
      }
    }

    const mergedPeriod = { ...period.toJSON(), ...payload_to_update } as TypeForPeriodsConfig;

    if (!mergedPeriod.is_break && !mergedPeriod.is_pt && !mergedPeriod.is_free_period && !mergedPeriod.is_library && !mergedPeriod.is_seminar) {
      if (mergedPeriod.staff_enrollment_id) {
        const teacher_available = await this.checkTeacherAvailability(mergedPeriod, class_day_config, school_timetable_config);
        if (!teacher_available.result) {
          return ctx.response.badRequest({ message: teacher_available.message });
        }
      }

      if (mergedPeriod.lab_id) {
        const lab_available = await this.checklabAvailability(mergedPeriod, class_day_config, school_timetable_config);
        if (!lab_available.result) {
          return ctx.response.badRequest({ message: lab_available.message });
        }
      }
    }

    period.merge(payload_to_update);
    await period.save();
    await this.syncActiveVersion(Number(period.division_id), Number(school_timetable_config.academic_year));

    await period.load('period_config_subject', (sq) => sq.preload('subject'));
    await period.load('period_config_class_day', (cq) => cq.preload('class'));
    await period.load('staff_enrollment', (seq) => seq.preload('staff'));
    await period.load('lab');

    return ctx.response.ok(period);
  }

  async deleteSinglePeriod(ctx: HttpContext) {
    const period_id = ctx.params.period_id || ctx.params.id;
    const period = await PeriodsConfig.find(period_id);
    if (!period) {
      return ctx.response.notFound({ message: 'Period not found' });
    }

    const class_day_config = await ClassDayConfig.find(period.class_day_config_id);
    const school_timetable_config = class_day_config
      ? await SchoolTimeTableConfig.find(class_day_config.school_timetable_config_id)
      : null;

    await period.delete();
    if (school_timetable_config) {
      await this.syncActiveVersion(Number(period.division_id), Number(school_timetable_config.academic_year));
    }
    return ctx.response.ok({ message: 'Period deleted successfully', id: period_id });
  }

  /** Working days and syllabus hours a division's timetable has to satisfy for a session. */
  private async loadSyllabusContext(divisionId: number, academicYear: number, schoolId?: number | null) {
    const division = await Divisions.query().where('id', divisionId).first()
    if (!division) return null
    const klass = await Classes.query().where('id', division.class_id).first()

    // Take the table names from the models so the join cannot drift from the real schema
    const schoolTable = SchoolTimeTableConfig.table
    const dayTable = ClassDayConfig.table
    const dayConfigs = await ClassDayConfig.query()
      .join(schoolTable, `${schoolTable}.id`, `${dayTable}.school_timetable_config_id`)
      .where(`${schoolTable}.academic_year`, academicYear)
      .where(`${dayTable}.class_id`, division.class_id)
      .select(`${dayTable}.*`)

    const yearLevel = normalizeYearLevel(klass?.class)
    const { counts, isSaturdayWorking } = await getWorkingDayCounts(
      academicYear,
      yearLevel,
      dayConfigs.map((c) => c.day)
    )
    const subjectBySdm = await getSubjectBySdm(divisionId, academicYear)
    const required = await requiredHoursForDivision(subjectBySdm, academicYear, division.class_id, schoolId)
    return { counts, isSaturdayWorking, subjectBySdm, required, dayConfigs, yearLevel }
  }

  /** YYYY-MM-DD of a stored date (the driver returns a Date even though the model types it as a string). */
  private dateKey(value: unknown): string | null {
    if (!value) return null
    const v: any = value
    return (typeof v.toISOString === 'function' ? v.toISOString() : String(v)).slice(0, 10)
  }

  /** Weekly timetable (periods grouped by weekday) from stored periods, e.g. a version snapshot. */
  private weekFromPeriods(periods: any[], dayById: Map<number, WeekDay>) {
    const byDay = new Map<WeekDay, AllocationPeriod[]>()
    for (const p of periods || []) {
      const day = dayById.get(Number(p.class_day_config_id)) ?? p.day ?? p.period_config_class_day?.day
      if (!day || !WEEKDAYS.includes(day)) continue
      const list = byDay.get(day as WeekDay) || []
      // only what the hours calculation reads, so the cache stays small
      list.push({
        start_time: p.start_time,
        end_time: p.end_time,
        is_break: p.is_break,
        is_pt: p.is_pt,
        is_free_period: p.is_free_period,
        is_library: p.is_library,
        is_seminar: p.is_seminar,
        subjects_division_masters_id: p.subjects_division_masters_id,
        batch_name: p.batch_name,
      })
      byDay.set(day as WeekDay, list)
    }
    return [...byDay].map(([day, dayPeriods]) => ({ day, periods: dayPeriods }))
  }

  /**
   * Hours the timetable of a division gives each subject over the session, and how they compare with the
   * syllabus. The timetable history is followed: every saved version counts for the working days inside its
   * own dates; the active version is replaced by `liveDays` (the unsaved timetable being edited) when given.
   */
  private async computeAllocation(
    divisionId: number,
    academicYear: number,
    schoolId?: number | null,
    liveDays?: { class_day_config_id: number; periods: any[] }[],
    editingTermId?: number
  ) {
    const info = await this.loadSyllabusContext(divisionId, academicYear, schoolId)
    if (!info) return null

    const dayById = new Map<number, WeekDay>(info.dayConfigs.map((c) => [Number(c.id), c.day as WeekDay]))
    const liveWeek = liveDays
      ? this.weekFromPeriods(
          liveDays.flatMap((d) => d.periods.map((p) => ({ ...p, class_day_config_id: d.class_day_config_id }))),
          dayById
        )
      : null

    // The snapshots are large (every period with its subject, teacher and lab), so only their dates are read
    // here; the weekly timetable of a version is fetched only when it is not cached, and not at all for the
    // active version when the timetable on screen replaces it.
    // Terms of the class: when configured, the timetable of the session is the timetables of its terms.
    const division = await Divisions.query().where('id', divisionId).first()
    const terms = division ? await listTerms(division.class_id, academicYear) : []
    const termIds = new Set(terms.map((t) => t.id))

    const allVersions = await TimetableVersion.query()
      .where('division_id', divisionId)
      .andWhere('academic_year', academicYear)
      .select('id', 'start_date', 'end_date', 'is_active', 'term_id', 'updated_at')
      .orderBy('id', 'asc')
    const versions = terms.length > 0 ? allVersions.filter((v) => v.term_id && termIds.has(v.term_id)) : allVersions

    const termStatus = {
      configured: terms.length,
      covered: terms.filter((t) => versions.some((v) => v.term_id === t.id)).length,
      missing: terms.filter((t) => !versions.some((v) => v.term_id === t.id)).map((t) => t.name),
      complete: terms.length === 0 || terms.every((t) => versions.some((v) => v.term_id === t.id)),
    }

    const cacheKey = (v: TimetableVersion) => `${v.id}:${v.updatedAt?.toMillis()}:${[...dayById].join(',')}`
    // The version the unsaved timetable on screen stands in for: the term being edited, else the live (active) one
    const isEdited = (v: TimetableVersion) => (editingTermId ? v.term_id === editingTermId : !!v.is_active)
    const missing = versions.filter((v) => !(isEdited(v) && liveWeek) && !TimeTableController.weekCache.has(cacheKey(v)))
    if (missing.length > 0) {
      const rows = await TimetableVersion.query().whereIn('id', missing.map((v) => v.id)).select('id', 'version_data')
      const dataById = new Map(rows.map((r) => [r.id, r.version_data]))
      for (const v of missing) {
        let parsed: any[] = []
        try {
          const raw = dataById.get(v.id)
          parsed = typeof raw === 'string' ? JSON.parse(raw) : (raw as any)
        } catch {
          parsed = []
        }
        if (TimeTableController.weekCache.size > 600) TimeTableController.weekCache.clear()
        TimeTableController.weekCache.set(cacheKey(v), this.weekFromPeriods(Array.isArray(parsed) ? parsed : [], dayById))
      }
    }

    const spans: AllocationSpan[] = []
    for (const v of versions) {
      const week: AllocationSpan['week'] =
        isEdited(v) && liveWeek ? liveWeek : TimeTableController.weekCache.get(cacheKey(v)) || []
      spans.push({
        priority: Number(v.id),
        start: this.dateKey(v.start_date),
        end: this.dateKey(v.end_date),
        week,
      })
    }

    // A session with no saved versions runs on its live timetable for the whole session
    if (versions.length === 0 && terms.length === 0) {
      const week =
        liveWeek ?? this.weekFromPeriods((await this.loadLivePeriods(divisionId, academicYear)).map((p) => p.toJSON()), dayById)
      if (week.length) spans.push({ priority: -1, start: null, end: null, week })
    }

    const range = await getSessionRange(academicYear)
    const closed = await getClosedDates(academicYear, info.yearLevel)
    const { allocated, spans: resolved } = allocateAcrossSpans(spans, range, closed, info.subjectBySdm)
    const { under, over } = compareWithSyllabus(info.required, allocated)

    const summary = [...info.required]
      .filter(([, v]) => v.hours > 0 || v.nonLecture)
      .map(([subject_id, v]) => {
        const hours = allocated.get(subject_id) || 0
        return {
          subject_id,
          name: v.name,
          required: v.hours,
          allocated: hours,
          is_non_lecture: !!v.nonLecture,
          status: hoursStatus(v.hours, hours),
        }
      })
    return { info, allocated, under, over, summary, spans: resolved, termStatus }
  }

  /** POST timetable/hours-check: running syllabus-hours total for a division, optionally for an unsaved week. */
  async getHoursCheck(ctx: HttpContext) {
    const divisionId = Number(ctx.request.input('division_id'))
    const academicYear = Number(ctx.request.input('academic_session_id') || ctx.request.input('academic_year'))
    if (!divisionId || !academicYear) {
      return ctx.response.badRequest({ message: 'division_id and academic_session_id are required' })
    }
    const days = ctx.request.input('days')
    const liveDays = Array.isArray(days)
      ? days.map((d: any) => ({ class_day_config_id: Number(d.class_day_config_id), periods: Array.isArray(d.periods) ? d.periods : [] }))
      : undefined

    const termId = Number(ctx.request.input('term_id')) || undefined
    const result = await this.computeAllocation(divisionId, academicYear, ctx.auth.user?.school_id, liveDays, termId)
    if (!result) return ctx.response.badRequest({ message: 'Division not found' })

    return ctx.response.ok({
      summary: result.summary,
      under: result.under,
      over: result.over,
      versions: result.spans,
      terms: result.termStatus,
    })
  }

  async getSyllabusHours(ctx: HttpContext) {
    const divisionId = Number(ctx.params.division_id)
    const academicYear = Number(ctx.request.input('academic_session_id') || ctx.request.input('academic_year'))
    if (!divisionId || !academicYear) {
      return ctx.response.badRequest({ message: 'division_id and academic_session_id are required' })
    }

    const info = await this.loadSyllabusContext(divisionId, academicYear, ctx.auth.user?.school_id)
    if (!info) return ctx.response.badRequest({ message: 'Division not found' })

    return ctx.response.ok({
      working_days: info.counts,
      is_saturday_working: info.isSaturdayWorking,
      required: [...info.required].map(([subject_id, v]) => ({
        subject_id,
        subject_name: v.name,
        total_hours: v.hours,
      })),
    })
  }

  /** Periods of a division's live timetable for a session, with the names a snapshot preview shows. */
  private async loadLivePeriods(divisionId: number, academicYear: number): Promise<PeriodsConfig[]> {
    const division = await Divisions.query().where('id', divisionId).first()
    const schoolConfig = await SchoolTimeTableConfig.query().where('academic_year', academicYear).first()
    if (!division || !schoolConfig) return []

    const dayConfigs = await ClassDayConfig.query()
      .where('school_timetable_config_id', schoolConfig.id)
      .andWhere('class_id', division.class_id)
    if (dayConfigs.length === 0) return []

    return PeriodsConfig.query()
      .where('division_id', divisionId)
      .whereIn('class_day_config_id', dayConfigs.map((c) => c.id))
      .preload('period_config_subject', (sq) => sq.preload('subject'))
      .preload('staff_enrollment', (seq) => seq.preload('staff'))
      .preload('lab')
  }

  /**
   * The active version is the snapshot loaded into the live timetable, so an edit to the live timetable
   * belongs to that snapshot only. Without this, edits never reached any snapshot and every snapshot
   * appeared to share one timetable. A failure here must not undo a save that already succeeded.
   */
  private async syncActiveVersion(divisionId: number, academicYear: number) {
    try {
      const active = await TimetableVersion.query()
        .where('division_id', divisionId)
        .andWhere('academic_year', academicYear)
        .andWhere('is_active', true)
        .first()
      if (!active) return

      active.version_data = JSON.stringify(await this.loadLivePeriods(divisionId, academicYear))
      await active.save()
    } catch (error) {
      console.error('Failed to sync active timetable version:', error)
    }
  }

  async saveTimetableVersion(ctx: HttpContext) {
    const { division_id, academic_session_id, academic_year, version_name, start_date, end_date, periods_config, is_active } = ctx.request.all();
    const sessionYear = academic_session_id || academic_year;

    if (!division_id || !sessionYear) {
      return ctx.response.badRequest({ message: 'division_id and academic_session_id/academic_year are required' });
    }

    const division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' });
    }

    let periodsToSave = periods_config;
    if (!periodsToSave || !Array.isArray(periodsToSave) || periodsToSave.length === 0) {
      periodsToSave = await this.loadLivePeriods(Number(division_id), Number(sessionYear));
    }

    // Determine version name
    const count = await TimetableVersion.query()
      .where('division_id', division_id)
      .andWhere('academic_year', Number(sessionYear))
      .count('* as total');
    const versionNumber = Number(count[0].$extras.total || 0) + 1;
    const finalVersionName = version_name?.trim() || `Version ${versionNumber}`;

    if (is_active !== false) {
      // Set existing versions as not active
      await TimetableVersion.query()
        .where('division_id', division_id)
        .andWhere('academic_year', Number(sessionYear))
        .update({ is_active: false });
    }

    const version = await TimetableVersion.create({
      division_id: division_id,
      academic_year: Number(sessionYear),
      version_name: finalVersionName,
      start_date: start_date || null,
      end_date: end_date || null,
      is_active: is_active ?? true,
      created_by: ctx.auth.user?.id || null,
      version_data: JSON.stringify(periodsToSave || []),
    });

    return ctx.response.status(201).json({
      message: 'Timetable version saved successfully',
      version: {
        ...version.toJSON(),
        version_data: typeof version.version_data === 'string' ? JSON.parse(version.version_data) : version.version_data
      }
    });
  }

  async getTimetableVersions(ctx: HttpContext) {
    const division_id = ctx.params.division_id;
    const academic_session = ctx.request.input('academic_session') || ctx.request.input('academic_session_id') || ctx.request.input('academic_year');

    // The snapshots are large (hundreds of KB each, many MB per class), so the list leaves them out and only
    // counts their periods in the database; a snapshot is read on its own with version/detail/:id.
    // ?with_data=1 still returns them all.
    const withData = ['1', 'true'].includes(String(ctx.request.input('with_data', '')))
    const query = TimetableVersion.query()
      .where('division_id', division_id)
      .preload('user')
      .orderBy('created_at', 'desc');
    if (!withData) {
      query.select(
        'id', 'division_id', 'academic_year', 'version_name', 'start_date', 'end_date', 'is_active', 'term_id',
        'created_by', 'created_at', 'updated_at',
        db.raw('CASE WHEN JSON_VALID(version_data) THEN JSON_LENGTH(version_data) ELSE 0 END AS total_periods')
      );
    }

    if (academic_session) {
      query.andWhere('academic_year', Number(academic_session));
    }

    const versions = await query;
    const formatted = versions.map(v => {
      if (!withData) {
        const { version_data: _omitted, ...rest } = v.toJSON() as any;
        return { ...rest, total_periods: Number(v.$extras.total_periods) || 0 };
      }
      let parsedData = [];
      try {
        parsedData = typeof v.version_data === 'string' ? JSON.parse(v.version_data) : v.version_data;
      } catch (e) {
        parsedData = [];
      }
      return {
        ...v.toJSON(),
        total_periods: Array.isArray(parsedData) ? parsedData.length : 0,
        version_data: parsedData,
      };
    });

    return ctx.response.ok(formatted);
  }

  async getTimetableVersionDetail(ctx: HttpContext) {
    const version_id = ctx.params.version_id || ctx.params.id;
    const version = await TimetableVersion.query()
      .where('id', version_id)
      .preload('user')
      .preload('division')
      .first();

    if (!version) {
      return ctx.response.notFound({ message: 'Timetable version not found' });
    }

    return ctx.response.ok({
      ...version.toJSON(),
      version_data: typeof version.version_data === 'string' ? JSON.parse(version.version_data) : version.version_data
    });
  }

  async restoreTimetableVersion(ctx: HttpContext) {
    const version_id = ctx.params.version_id || ctx.params.id;
    const version = await TimetableVersion.query().where('id', version_id).first();
    if (!version) {
      return ctx.response.notFound({ message: 'Timetable version not found' });
    }

    try {
      const restored = await applyVersionToLive(version);
      return ctx.response.ok({
        message: `Restored ${version.version_name || 'timetable version'} successfully (${restored} periods restored)`,
        version
      });
    } catch (error: any) {
      console.error('Error restoring timetable version:', error);
      return ctx.response.badRequest({ message: 'Failed to restore timetable version: ' + (error.message || 'Unknown error') });
    }
  }

  /** GET timetable/terms?class_id=&academic_year=&division_id= : the terms of a class, and which have a timetable. */
  async getTerms(ctx: HttpContext) {
    const classId = Number(ctx.request.input('class_id'))
    const academicYear = Number(ctx.request.input('academic_session_id') || ctx.request.input('academic_year'))
    const divisionId = Number(ctx.request.input('division_id')) || null
    if (!classId || !academicYear) {
      return ctx.response.badRequest({ message: 'class_id and academic_session_id are required' })
    }

    const terms = await listTerms(classId, academicYear)
    const versions = divisionId
      ? await TimetableVersion.query()
          .where('division_id', divisionId)
          .andWhere('academic_year', academicYear)
          .whereNotNull('term_id')
          .select('id', 'term_id', 'is_active')
      : []
    const today = todayKey()
    return ctx.response.ok(
      terms.map((t) => {
        const v = versions.find((x) => x.term_id === t.id)
        const start = dateOnly(t.start_date)!
        const end = dateOnly(t.end_date)!
        return {
          id: t.id,
          term_number: t.term_number,
          name: t.name,
          start_date: start,
          end_date: end,
          is_current: start <= today && today <= end,
          version_id: v?.id ?? null,
          has_timetable: !!v,
          is_active: !!v?.is_active,
        }
      })
    )
  }

  /**
   * POST timetable/terms: replaces the terms of a class for a session with the given list
   * { class_id, academic_session_id, terms: [{ name, start_date, end_date }] }, in term order.
   */
  async saveTerms(ctx: HttpContext) {
    const classId = Number(ctx.request.input('class_id'))
    const academicYear = Number(ctx.request.input('academic_session_id') || ctx.request.input('academic_year'))
    const input = ctx.request.input('terms')
    if (!classId || !academicYear || !Array.isArray(input) || input.length === 0) {
      return ctx.response.badRequest({ message: 'class_id, academic_session_id and at least one term are required' })
    }

    const terms = input.map((t: any, i: number) => ({
      term_number: i + 1,
      name: String(t.name || '').trim() || `Term ${i + 1}`,
      start_date: dateOnly(t.start_date),
      end_date: dateOnly(t.end_date),
    }))
    for (const t of terms) {
      if (!t.start_date || !t.end_date) {
        return ctx.response.badRequest({ message: `${t.name}: start date and end date are required` })
      }
      if (t.start_date > t.end_date) {
        return ctx.response.badRequest({ message: `${t.name}: the end date is before the start date` })
      }
    }
    for (let i = 1; i < terms.length; i++) {
      if (terms[i].start_date! <= terms[i - 1].end_date!) {
        return ctx.response.badRequest({
          message: `${terms[i].name} must start after ${terms[i - 1].name} ends (terms cannot overlap)`,
        })
      }
    }

    const trx = await db.transaction()
    try {
      const existing = await AcademicTerm.query()
        .where('class_id', classId)
        .andWhere('academic_year', academicYear)
        .useTransaction(trx)
      const byNumber = new Map(existing.map((e) => [e.term_number, e]))

      for (const t of terms) {
        const row = byNumber.get(t.term_number)
        if (row) {
          row.merge({ name: t.name, start_date: t.start_date!, end_date: t.end_date! })
          await row.useTransaction(trx).save()
        } else {
          await AcademicTerm.create(
            { academic_year: academicYear, class_id: classId, term_number: t.term_number, name: t.name, start_date: t.start_date!, end_date: t.end_date! },
            { client: trx }
          )
        }
      }

      // Terms that were dropped: their timetables stay as history but stop being a term's timetable
      const dropped = existing.filter((e) => e.term_number > terms.length)
      if (dropped.length > 0) {
        await TimetableVersion.query()
          .whereIn('term_id', dropped.map((d) => d.id))
          .useTransaction(trx)
          .update({ term_id: null })
        await AcademicTerm.query().whereIn('id', dropped.map((d) => d.id)).useTransaction(trx).delete()
      }

      // The timetable of a term runs on the term's dates
      const saved = await AcademicTerm.query()
        .where('class_id', classId)
        .andWhere('academic_year', academicYear)
        .useTransaction(trx)
      for (const term of saved) {
        await TimetableVersion.query()
          .where('term_id', term.id)
          .useTransaction(trx)
          .update({ start_date: dateOnly(term.start_date), end_date: dateOnly(term.end_date), version_name: term.name })
      }

      await trx.commit()
    } catch (error: any) {
      await trx.rollback()
      console.error('Error saving terms:', error)
      return ctx.response.badRequest({ message: 'Failed to save terms: ' + (error.message || 'Unknown error') })
    }

    return this.getTerms(ctx)
  }

  /**
   * POST timetable/terms/activate { division_id, term_id }: opens a term's timetable for editing. The term's
   * saved copy is what gets edited, so this never changes what the other users see. A term without a copy yet
   * starts as a copy of the previous term's timetable (or of the live one for the first term). When the term is
   * the one running today the copy becomes the live timetable.
   */
  async activateTerm(ctx: HttpContext) {
    const divisionId = Number(ctx.request.input('division_id'))
    const termId = Number(ctx.request.input('term_id'))
    const term = termId ? await AcademicTerm.find(termId) : null
    const division = divisionId ? await Divisions.query().where('id', divisionId).first() : null
    if (!term || !division || division.class_id !== term.class_id) {
      return ctx.response.badRequest({ message: 'Division and term must belong to the same class' })
    }

    try {
      let version = await TimetableVersion.query()
        .where('division_id', divisionId)
        .andWhere('academic_year', term.academic_year)
        .andWhere('term_id', term.id)
        .first()
      let created = false

      if (!version) {
        await this.syncActiveVersion(divisionId, term.academic_year)

        const earlier = await listTerms(term.class_id, term.academic_year)
        let source: any[] | null = null
        for (const t of earlier.filter((x) => x.term_number < term.term_number).reverse()) {
          const prev = await TimetableVersion.query()
            .where('division_id', divisionId)
            .andWhere('academic_year', term.academic_year)
            .andWhere('term_id', t.id)
            .first()
          if (prev) {
            source = parseVersionPeriods(prev)
            break
          }
        }
        if (!source) {
          source = (await this.loadLivePeriods(divisionId, term.academic_year)).map((p) => p.toJSON())
        }

        version = await TimetableVersion.create({
          division_id: divisionId,
          academic_year: term.academic_year,
          term_id: term.id,
          version_name: term.name,
          start_date: dateOnly(term.start_date),
          end_date: dateOnly(term.end_date),
          is_active: false,
          created_by: ctx.auth.user?.id || null,
          version_data: JSON.stringify(source),
        })
        created = true
      }

      const today = todayKey()
      const isCurrent = dateOnly(term.start_date)! <= today && today <= dateOnly(term.end_date)!
      if (created && isCurrent) await applyVersionToLive(version)

      return ctx.response.ok({ message: `${term.name} timetable is ready`, version_id: version.id, created })
    } catch (error: any) {
      console.error('Error opening term:', error)
      return ctx.response.badRequest({ message: 'Failed to open the term timetable: ' + (error.message || 'Unknown error') })
    }
  }

  /**
   * POST timetable/terms/make-live { division_id, term_id }: puts a term's saved timetable on the live timetable
   * now, whatever today's date. The daily switch still moves the division to today's term on the next day.
   */
  async makeTermLive(ctx: HttpContext) {
    const divisionId = Number(ctx.request.input('division_id'))
    const termId = Number(ctx.request.input('term_id'))
    const term = termId ? await AcademicTerm.find(termId) : null
    const division = divisionId ? await Divisions.query().where('id', divisionId).first() : null
    if (!term || !division || division.class_id !== term.class_id) {
      return ctx.response.badRequest({ message: 'Division and term must belong to the same class' })
    }

    const version = await TimetableVersion.query()
      .where('division_id', divisionId)
      .andWhere('academic_year', term.academic_year)
      .andWhere('term_id', term.id)
      .first()
    if (!version) return ctx.response.badRequest({ message: `${term.name} has no timetable yet` })

    try {
      await applyVersionToLive(version)
      return ctx.response.ok({ message: `${term.name} timetable is now live` })
    } catch (error: any) {
      console.error('Error making term live:', error)
      return ctx.response.badRequest({ message: 'Failed to make the term live: ' + (error.message || 'Unknown error') })
    }
  }

  /**
   * Periods of the other divisions that run during a term, in the shape the teacher and lab clash checks read.
   * A division whose class has terms contributes the saved timetable of every term overlapping these dates; any
   * other division runs on its live timetable. With `includeOwn` the division's own saved copy is added too.
   */
  private async termClashPool(divisionId: number, term: AcademicTerm, includeOwn = false): Promise<PeriodsConfig[]> {
    const year = term.academic_year
    const start = dateOnly(term.start_date)!
    const end = dateOnly(term.end_date)!
    const yearTerms = await AcademicTerm.query().where('academic_year', year)
    const overlapping = yearTerms.filter((t) => dateOnly(t.start_date)! <= end && dateOnly(t.end_date)! >= start)
    const classesWithTerms = [...new Set(yearTerms.map((t) => t.class_id))]
    const pool: any[] = []

    if (overlapping.length > 0) {
      const versions = await TimetableVersion.query()
        .whereIn('term_id', overlapping.map((t) => t.id))
        .if(!includeOwn, (q) => q.whereNot('division_id', divisionId))
        .if(includeOwn, (q) => q.where((w) => w.whereNot('division_id', divisionId).orWhere('term_id', term.id)))
      for (const v of versions) {
        for (const p of parseVersionPeriods(v)) pool.push({ ...p, division_id: v.division_id })
      }
    }

    const schoolConfig = await SchoolTimeTableConfig.query().where('academic_year', year).first()
    if (schoolConfig) {
      const dayConfigs = await ClassDayConfig.query().where('school_timetable_config_id', schoolConfig.id)
      const termDivisionIds =
        classesWithTerms.length > 0
          ? (await Divisions.query().whereIn('class_id', classesWithTerms).select('id')).map((d) => d.id)
          : []
      const live = await PeriodsConfig.query()
        .whereIn('class_day_config_id', dayConfigs.map((c) => c.id))
        .whereNot('division_id', divisionId)
        .if(termDivisionIds.length > 0, (q) => q.whereNotIn('division_id', termDivisionIds))
      for (const p of live) pool.push(p.toJSON())
    }

    // names for the conflict message ("Class/Year 2nd BHMS Div A")
    const divisionIds = [...new Set(pool.map((p) => Number(p.division_id)))]
    const divisions = divisionIds.length > 0 ? await Divisions.query().whereIn('id', divisionIds).preload('class') : []
    const byId = new Map(divisions.map((d) => [Number(d.id), d]))
    return pool.map((p, i) => {
      const d = byId.get(Number(p.division_id))
      return {
        ...p,
        id: -(i + 1), // never equal to a real period id, so no pool entry is mistaken for the period being checked
        division: d ? { division: d.division } : undefined,
        period_config_class_day: d?.class ? { class: { class: d.class.class } } : undefined,
      }
    }) as unknown as PeriodsConfig[]
  }

  /**
   * PUT timetable/term/week { division_id, term_id, days }: saves the week being edited into the term's own saved
   * timetable, with the same checks as the live save. The live timetable is only replaced when this term is the
   * one running today (or already live), so editing another term cannot change what anyone else sees.
   */
  async saveTermWeek(ctx: HttpContext) {
    const { division_id, days } = await UpdateValidatorForPeriodConfigWeek.validate(ctx.request.all())
    const termId = Number(ctx.request.input('term_id'))
    const term = termId ? await AcademicTerm.find(termId) : null
    const division = division_id ? await Divisions.query().where('id', division_id).first() : null
    if (!term || !division || division.class_id !== term.class_id) {
      return ctx.response.badRequest({ message: 'Division and term must belong to the same class' })
    }

    const version = await TimetableVersion.query()
      .where('division_id', division.id)
      .andWhere('academic_year', term.academic_year)
      .andWhere('term_id', term.id)
      .first()
    if (!version) return ctx.response.badRequest({ message: 'Open the term first: it has no timetable yet' })

    const schoolConfig = await SchoolTimeTableConfig.query().where('academic_year', term.academic_year).first()
    if (!schoolConfig) return ctx.response.badRequest({ message: 'School Time Table Config not found' })

    const dayConfigs = await ClassDayConfig.query()
      .where('school_timetable_config_id', schoolConfig.id)
      .andWhere('class_id', division.class_id)
    const dayConfigById = new Map(dayConfigs.map((d) => [Number(d.id), d]))
    for (const d of days) {
      if (!dayConfigById.has(Number(d.class_day_config_id))) {
        return ctx.response.badRequest({ message: `Class Day Config ${d.class_day_config_id} not found` })
      }
    }

    const existing = parseVersionPeriods(version)
    const dayIdByName = new Map(dayConfigs.map((d) => [d.day, Number(d.id)]))
    const periodDayId = (p: any) => Number(p.class_day_config_id ?? dayIdByName.get(p.day))
    const editedDayIds = new Set(days.map((d) => Number(d.class_day_config_id)))
    const retained = existing.filter((p) => !editedDayIds.has(periodDayId(p)))
    const existingById = new Map(existing.map((p) => [Number(p.id), p]))
    let nextId = existing.reduce((m, p) => Math.max(m, Number(p.id) || 0), 0)

    // The clash checks read the other divisions' timetables of the same dates, plus what this division keeps
    const pool = await this.termClashPool(division.id, term)
    let poolSeq = pool.length + 1
    const addToPool = (p: any) => pool.push({ ...p, id: -(poolSeq++) } as unknown as PeriodsConfig)
    for (const p of retained) addToPool({ ...p, class_day_config_id: periodDayId(p), division_id: division.id })

    const built: any[] = []
    try {
      for (const day of days) {
        const dayConfig = dayConfigById.get(Number(day.class_day_config_id))!
        for (let i = 0; i < day.periods.length; i++) {
          const incoming = day.periods[i]
          const previous = incoming.id ? existingById.get(Number(incoming.id)) : undefined
          const merged: any = {
            ...(previous || {}),
            class_day_config_id: Number(day.class_day_config_id),
            division_id: division.id,
            period_order: incoming.period_order,
            start_time: incoming.start_time ?? previous?.start_time ?? null,
            end_time: incoming.end_time ?? previous?.end_time ?? null,
            is_break: incoming.is_break ?? previous?.is_break ?? false,
            subjects_division_masters_id: incoming.subjects_division_masters_id ?? (incoming.subjects_division_masters_id === null ? null : previous?.subjects_division_masters_id ?? null),
            staff_enrollment_id: incoming.staff_enrollment_id ?? (incoming.staff_enrollment_id === null ? null : previous?.staff_enrollment_id ?? null),
            lab_id: incoming.lab_id ?? (incoming.lab_id === null ? null : previous?.lab_id ?? null),
            is_pt: incoming.is_pt ?? previous?.is_pt ?? false,
            is_free_period: incoming.is_free_period ?? previous?.is_free_period ?? false,
            is_library: incoming.is_library ?? previous?.is_library ?? false,
            is_seminar: incoming.is_seminar ?? previous?.is_seminar ?? false,
            batch_name: incoming.batch_name ?? (incoming.batch_name === null ? null : previous?.batch_name ?? null),
          }
          if (merged.is_break) {
            Object.assign(merged, {
              subjects_division_masters_id: null,
              staff_enrollment_id: null,
              lab_id: null,
              is_pt: false,
              is_free_period: false,
              is_library: false,
              is_seminar: false,
              batch_name: null,
            })
          }
          delete merged.id

          if (!merged.is_break && !merged.is_pt && !merged.is_free_period && !merged.is_library && !merged.is_seminar) {
            if (merged.staff_enrollment_id) {
              const teacher = await this.checkTeacherAvailability(merged, dayConfig, schoolConfig, undefined, undefined, pool)
              if (!teacher.result) {
                return ctx.response.badRequest({ message: `Day ${dayConfig.day} Period ${i + 1}: ${teacher.message}` })
              }
            }
            if (merged.lab_id) {
              const lab = await this.checklabAvailability(merged, dayConfig, schoolConfig, undefined, undefined, pool)
              if (!lab.result) {
                return ctx.response.badRequest({ message: `Day ${dayConfig.day} Period ${i + 1}: ${lab.message}` })
              }
            }
          }

          addToPool(merged)
          built.push({ ...merged, id: previous ? Number(previous.id) : ++nextId })
        }
      }

      // Names shown by the timetable screens, as a live period carries them
      const ids = (key: string) => [...new Set(built.map((p) => p[key]).filter(Boolean).map(Number))]
      const sdmIds = ids('subjects_division_masters_id')
      const staffIds = ids('staff_enrollment_id')
      const labIds = ids('lab_id')
      const sdms = sdmIds.length ? await SubjectDivisionMaster.query().whereIn('id', sdmIds).preload('subject') : []
      const enrollments = staffIds.length ? await StaffEnrollment.query().whereIn('id', staffIds).preload('staff') : []
      const labs = labIds.length ? await LabConfig.query().whereIn('id', labIds) : []
      const sdmById = new Map(sdms.map((r) => [Number(r.id), r.toJSON()]))
      const enrollmentById = new Map(enrollments.map((r) => [Number(r.id), r.toJSON()]))
      const labById = new Map(labs.map((r) => [Number(r.id), r.toJSON()]))
      for (const p of built) {
        p.period_config_subject = p.subjects_division_masters_id ? sdmById.get(Number(p.subjects_division_masters_id)) ?? null : null
        p.staff_enrollment = p.staff_enrollment_id ? enrollmentById.get(Number(p.staff_enrollment_id)) ?? null : null
        p.lab = p.lab_id ? labById.get(Number(p.lab_id)) ?? null : null
      }

      version.version_data = JSON.stringify([...retained, ...built])
      await version.save()

      const today = todayKey()
      const isCurrent = dateOnly(term.start_date)! <= today && today <= dateOnly(term.end_date)!
      const appliedToLive = isCurrent || !!version.is_active
      if (appliedToLive) await applyVersionToLive(version)

      return ctx.response.ok({ message: 'Term timetable saved', applied_to_live: appliedToLive })
    } catch (error: any) {
      console.error('Save term week error:', error)
      return ctx.response.badRequest({ message: 'Error updating term timetable: ' + (error.message || 'Unknown error') })
    }
  }

  async deleteTimetableVersion(ctx: HttpContext) {
    const version_id = ctx.params.version_id || ctx.params.id;
    const version = await TimetableVersion.query().where('id', version_id).first();
    if (!version) {
      return ctx.response.notFound({ message: 'Timetable version not found' });
    }

    await version.delete();
    return ctx.response.ok({ message: 'Timetable version deleted successfully' });
  }

  async deleteClassDayConfig(ctx: HttpContext) {
    const id = ctx.params.id;
    const config = await ClassDayConfig.query()
      .where('id', id)
      .first();

    if (!config) {
      return ctx.response.notFound({ message: 'Configuration not found' });
    }

    // Delete associated periods first to be safe (though cascade should handle it if set up)
    await PeriodsConfig.query().where('class_day_config_id', id).delete();
    
    await config.delete();
    clearDayConfigCache()

    return ctx.response.status(200).json({
      message: 'Class day configuration deleted successfully'
    });
  }

  async checkAvailabilityForConfiguredPeriod(ctx: HttpContext) {
    /**
     * 
     * we need to check for , 
     * 1 . avability of teacher for perticular time  (Check),
     * 2 . Constant occurance of same subject in a week , and per day 
     * 3 . lab availability (Check)
     * 4 . if the period is free , validate , can not have more then 2 free periods in a day
     * 5 . if the period is break , validate , can not have more then 2 breaks in a day
     * 6 . if the period is pt , validate , can not have more then 2 pt in a day
     * 7.  validation for teacher , techer should not have more then 5 periods in a
     *  day , and should not hae more then 16 periods in a week
     *  
     * 
     *  */

    let payload = await ValidatorForCheckPeriodConfig.validate(ctx.request.all());

    // check if class_day_config_id is valid
    let class_day_config = await ClassDayConfig
      .query()
      .where('id', payload.class_day_config_id)
      .first()
    if (!class_day_config) {
      return ctx.response.badRequest({ message: 'Class Day Config not found' })
    }
    // check school_timetable_config_id
    let school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('id', class_day_config.school_timetable_config_id)
      .first()
    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' })
    }

    // Now check if the teacher is available for this period
    // Editing a term: compare with the other divisions' timetables of the term's dates, not the live ones
    const termId = Number(ctx.request.input('term_id')) || null
    const term = termId ? await AcademicTerm.find(termId) : null
    const pool = term && payload.division_id ? await this.termClashPool(Number(payload.division_id), term, true) : undefined

    let result = await this.checkTeacherAvailability(payload, class_day_config, school_timetable_config, undefined, undefined, pool)
    if (result.result === false) {
      return ctx.response.badRequest({
        code: result.status,
        message: result.message
      })
    }
    // 2 . Constant occurance of same subject in a week , and per day

    // 3 . lab availability
    if (payload.lab_id) {
      let lab_result = await this.checklabAvailability(payload, class_day_config, school_timetable_config, undefined, undefined, pool)
      if (lab_result.result === false) {
        return ctx.response.badRequest({
          code: lab_result.status,
          message: lab_result.message
        })
      }
    }

    return ctx.response.status(200).json({ message: 'Teacher is available for this period' })

  }

  /*
   * check whether the teacher is already assigned to another period in the same time slot.
     check total number of periods assigned to the teacher in a day and week. 
   * 
   */
  private async checkTeacherAvailability(
    period_config: TypeForPeriodsConfig,
    class_day_config: ClassDayConfig,
    school_timetable_config: SchoolTimeTableConfig,
    cachedSameDayConfigIds?: number[],
    cachedWeekConfigIds?: number[],
    cachedAllWeekPeriods?: PeriodsConfig[],
  ): Promise<{ result: boolean, status: string, message: string }> {
    if (period_config.staff_enrollment_id === null || period_config.staff_enrollment_id === undefined) {
      return {
        result: true,
        status: 'TEACHER_AVAILABLE',
        message: 'No teacher assigned to this period.'
      };
    }

    // Fetch all staff enrollments for the same teacher (staff_id) across all classes/years
    const currentEnrollment = await db.from('staff_enrollments')
      .where('id', period_config.staff_enrollment_id)
      .first()

    let allEnrollmentIds = [period_config.staff_enrollment_id]
    if (currentEnrollment?.staff_id) {
      const sameTeacherEnrollments = await db.from('staff_enrollments')
        .where('staff_id', currentEnrollment.staff_id)
        .select('id')
      allEnrollmentIds = sameTeacherEnrollments.map(e => Number(e.id))
    }

    // Fetch all day configs for this day across ALL classes/years in the school config
    let sameDayConfigIds = cachedSameDayConfigIds;
    if (!sameDayConfigIds) {
      sameDayConfigIds = await sameDayConfigIdsFor(class_day_config.school_timetable_config_id, class_day_config.day);
    }

    // The slot being (re)assigned is replaced by this period, so the row currently stored in the
    // same division / day / period / batch must not count as another lecture. A period copied in
    // from a saved timetable version carries a different id than the live row, so the id check
    // alone is not enough.
    const isSameSlot = (p: { division_id?: number | null; class_day_config_id: number; period_order: number; batch_name?: string | null }) =>
      period_config.division_id != null &&
      Number(p.division_id) === Number(period_config.division_id) &&
      Number(p.class_day_config_id) === Number(period_config.class_day_config_id) &&
      Number(p.period_order) === Number(period_config.period_order) &&
      (p.batch_name || '') === (period_config.batch_name || '')

    const periods = cachedAllWeekPeriods
      ? cachedAllWeekPeriods.filter(p =>
          p.staff_enrollment_id && allEnrollmentIds.includes(p.staff_enrollment_id) &&
          sameDayConfigIds!.includes(p.class_day_config_id) &&
          p.start_time !== null &&
          p.end_time !== null &&
          (!period_config.id || p.id !== period_config.id) &&
          !isSameSlot(p)
        )
      : (await PeriodsConfig.query()
          .whereIn('staff_enrollment_id', allEnrollmentIds)
          .whereIn('class_day_config_id', sameDayConfigIds)
          .whereNotNull('start_time')
          .whereNotNull('end_time')
          .preload('period_config_class_day', (q) => q.preload('class'))
          .preload('division')
          .if(period_config.id, (query) => query.whereNot('id', period_config.id!))
        ).filter((p) => !isSameSlot(p));

    // 1. Check for time overlap
    const newStart = this.timeToMinutes(period_config.start_time);
    const newEnd = this.timeToMinutes(period_config.end_time);
    for (const period of periods) {
      // A saved timetable version can place the lecture at a different period number or time than
      // the live rows of the same division, which the save replaces; they are not another lecture.
      if (
        period_config.division_id != null &&
        Number(period.division_id) === Number(period_config.division_id) &&
        Number(period.class_day_config_id) === Number(period_config.class_day_config_id)
      ) {
        continue;
      }
      const existingStart = this.timeToMinutes(period.start_time);
      const existingEnd = this.timeToMinutes(period.end_time);

      if (newStart < existingEnd && newEnd > existingStart) {
        const className = (period as any).period_config_class_day?.class?.class ? `Class/Year ${(period as any).period_config_class_day.class.class}` : '';
        const divisionName = (period as any).division?.division ? `Div ${(period as any).division.division}` : '';
        const locationStr = [className, divisionName].filter(Boolean).join(' ');
        
        return {
          result: false,
          status: 'TEACHER_NOT_AVAILABLE',
          message: `Teacher is already assigned to another lecture${locationStr ? ` (${locationStr})` : ''} at this time slot (${period.start_time} - ${period.end_time}).`
        }
      }
    }

    // 2. Check for max periods per day (an empty setting means no limit)
    const maxPerDay = Number(school_timetable_config.teacher_max_periods_per_day) || 0;
    if (maxPerDay > 0 && periods.length >= maxPerDay) {
      return {
        result: false,
        status: 'PERIODS_LIMIT_FOR_TEACHER_EXCEEDED_FOR_DAY',
        message: `Teacher cannot have more than ${maxPerDay} periods in a day.`
      }
    }

    // 3. Check for max periods per week (an empty setting means no limit, so nothing is counted)
    const maxPerWeek = Number(school_timetable_config.teacher_max_periods_per_week) || 0;
    if (maxPerWeek <= 0) {
      return {
        result: true,
        status: 'TEACHER_AVAILABLE',
        message: 'Teacher is available for this period.'
      };
    }

    let weekConfigIds = cachedWeekConfigIds;
    if (!weekConfigIds) {
      weekConfigIds = await weekConfigIdsFor(class_day_config.school_timetable_config_id);
    }

    const periodsForWeekCount = cachedAllWeekPeriods
      ? cachedAllWeekPeriods.filter(p =>
          p.staff_enrollment_id && allEnrollmentIds.includes(p.staff_enrollment_id) &&
          weekConfigIds!.includes(p.class_day_config_id)
        ).length
      : Number((await PeriodsConfig.query()
          .whereIn('staff_enrollment_id', allEnrollmentIds)
          .whereIn('class_day_config_id', weekConfigIds)
          .count('* as total'))[0].$extras.total);

    if (periodsForWeekCount >= maxPerWeek) {
      return {
        result: false,
        status: 'PERIODS_LIMIT_FOR_TEACHER_EXCEEDED_FOR_WEEK',
        message: `Teacher cannot have more than ${maxPerWeek} periods in a week.`
      }
    }

    return {
      result: true,
      status: 'TEACHER_AVAILABLE',
      message: 'Teacher is available for this period.'
    };
  }

  private async checklabAvailability(
    period_config: TypeForPeriodsConfig,
    class_day_config: ClassDayConfig,
    school_timetable_config: SchoolTimeTableConfig,
    cachedSameDayConfigIds?: number[],
    cachedLabConfig?: LabConfig,
    cachedAllWeekPeriods?: PeriodsConfig[],
  ): Promise<{ result: boolean, status: string, message: string }> {

    let lab_config: LabConfig | null | undefined = cachedLabConfig;
    if (!lab_config) {
      lab_config = await LabConfig.query()
        .where('id', period_config.lab_id!)
        .andWhere('school_timetable_config_id', class_day_config.school_timetable_config_id)
        .first();
    }

    if (!lab_config) {
      return {
        result: false,
        status: 'LAB_NOT_AVAILABLE',
        message: 'Lab not found for this period.'
      }
    }

    let sameDayConfigIds = cachedSameDayConfigIds;
    if (!sameDayConfigIds) {
      let check_class_day_config = await ClassDayConfig.query()
        .where('id', period_config.class_day_config_id)
        .first();

      sameDayConfigIds = await sameDayConfigIdsFor(school_timetable_config.id, check_class_day_config!.day);
    }

    const periods = cachedAllWeekPeriods
      ? cachedAllWeekPeriods.filter(p =>
          p.lab_id === period_config.lab_id &&
          sameDayConfigIds!.includes(p.class_day_config_id) &&
          p.start_time !== null &&
          p.end_time !== null &&
          (!period_config.id || p.id !== period_config.id)
        )
      : await PeriodsConfig.query()
          .where('lab_id', period_config.lab_id!)
          .whereIn('class_day_config_id', sameDayConfigIds)
          .whereNotNull('start_time')
          .whereNotNull('end_time')
          .if(period_config.id, (query) => query.whereNot('id', period_config.id!));

    // 1. Check for time overlap and capacity
    const newStart = this.timeToMinutes(period_config.start_time);
    const newEnd = this.timeToMinutes(period_config.end_time);

    let concurrent_usage = 0;
    for (const period of periods) {
      const existingStart = this.timeToMinutes(period.start_time);
      const existingEnd = this.timeToMinutes(period.end_time);
      if (newStart < existingEnd && newEnd > existingStart) {
        concurrent_usage += 1;
      }
    }

    if (lab_config.max_capacity !== null && (concurrent_usage + 1) > lab_config.max_capacity) {
      return {
        result: false,
        status: 'LAB_NOT_AVAILABLE',
        message: `Lab capacity exceeded. Max classes allowed: ${lab_config.max_capacity}. Currently in use by ${concurrent_usage} other classes.`
      }
    }

    if (lab_config.availability_per_day !== null && (periods.length + 1) > lab_config.availability_per_day) {
      return {
        result: false,
        status: 'LAB_NOT_AVAILABLE',
        message: `Lab daily availability exceeded. Max periods allowed per day: ${lab_config.availability_per_day}.`
      }
    }

    return {
      result: true,
      status: 'LAB_AVAILABLE',
      message: 'Lab is available for this period.'
    }

  }

  // Helper to convert HH:mm string to minutes
  private timeToMinutes(time: string): number {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  /**
   * Auto-generate a weekly timetable for a class/division.
   * Returns periods config for each day, according to all configs and constraints.
   * Input: ctx, class_id, division_id, academic_session_id
   */
  async generateWeeklyTimeTableForClass(ctx: HttpContext) {
    const division_id = ctx.params.division_id;
    const academic_session_id = ctx.request.input('academic_session');
    const {
      free_periods_count = 2,
      include_pt_periods = false,
      selected_labs = [],
      subject_preferences = [],
      max_periods_per_day,
      default_period_duration,
      lab_enabled,
      pt_enabled,
      breaks = [] // Array of { period_order: number, duration: number }
    } = ctx.request.body();

    console.log("ctx.request.body()" ,ctx.request.body())

    // 1. Validate division, class, user
    const division = await Divisions.query().where('id', division_id).first();
    if (!division) {
      return ctx.response.badRequest({ message: 'Division not found' });
    }
    let clas = await Classes.query()
      .where('id', division.class_id)
      .andWhere('school_id', ctx.auth.user!.school_id as number)
      .first();

    if (!clas) {
      return ctx.response.badRequest({ message: 'Class not found for provided Division' });
    }

    if (division.class_id !== clas?.id) {
      return ctx.response.badRequest({ message: 'Division does not belong to class' });
    }

    // 2. Fetch configs
    const school_timetable_config = await SchoolTimeTableConfig.query()
      .preload('lab_config')
      .preload('class_day_config', (query) => {
        query.where('class_id', clas.id);
      })
      .where('academic_year', academic_session_id as number)
      .first();
    if (!school_timetable_config) {
      return ctx.response.badRequest({ message: 'School Time Table Config not found' });
    }
    const class_day_configs = school_timetable_config.class_day_config;
    if (!class_day_configs || class_day_configs.length === 0) {
      return ctx.response.badRequest({
        message: 'No day configuration found for this class. Please configure working days and periods first.'
      });
    }

    let lab_configs : LabConfig[] = school_timetable_config.lab_config;

    // Only use labs selected by user
    if (selected_labs && selected_labs.length > 0) {
      lab_configs = lab_configs.filter(lab => selected_labs.includes(lab.id));
    }

    // 2.1. Fetch subject-division mappings and staff assignments
    const subjectDivisionMasters = await SubjectDivisionMaster.query()
      .preload('subject_staff_divisioin_master')
      .preload('subject')
      .where('division_id', division_id)
      .andWhere('academic_year', academic_session_id as number)
      .andWhere('status', 'Active');

    if (!subjectDivisionMasters || subjectDivisionMasters.length === 0) {
      return ctx.response.badRequest({
        message: 'No active subjects are assigned to this division. Please assign subjects to the division first.'
      });
    }

    // Build a map: subjectDivisionId -> { subject, teachers: [staffEnrollmentId, ...] }
    const subjectTeacherMap: Record<number, { subject: any, teachers: (number | null)[] }> = {};
    for (const sdm of subjectDivisionMasters) {
      const activeTeachers = sdm.subject_staff_divisioin_master
        .filter((ssm) => ssm.status === 'Active')
        .map((ssm) => ssm.staff_enrollment_id);

      subjectTeacherMap[sdm.id] = {
        subject: sdm.subject,
        teachers: activeTeachers.length > 0 ? activeTeachers : [null],
      };
    }

    // Build subject preference map: subject_id -> { periods_per_week, priority }
    const subjectPrefMap: Record<number, { periods_per_week: number, priority: number }> = {};
    for (const pref of subject_preferences) {
      subjectPrefMap[pref.subject_id] = { periods_per_week: pref.periods_per_week, priority: pref.priority };
    }

    // Sort subjectDivisionIds by user priority (higher priority first)
    let subjectDivisionIds = Object.keys(subjectTeacherMap).map(Number);
    subjectDivisionIds.sort((a, b) => {
      const aPriority = subjectPrefMap[subjectTeacherMap[a].subject.id]?.priority ?? 0;
      const bPriority = subjectPrefMap[subjectTeacherMap[b].subject.id]?.priority ?? 0;
      return bPriority - aPriority;
    });

    // Track subject assignment count for the whole week
    let subjectWeekCount: Record<number, number> = {};
    subjectDivisionIds.forEach(id => subjectWeekCount[id] = 0);

    // Pre-cache ClassDayConfigs for the week and day-level mapping to optimize query performance (3x query reduction)
    const allClassDayConfigs = await ClassDayConfig.query()
      .where('school_timetable_config_id', school_timetable_config.id)
      .andWhere('class_id', clas.id)
      .select('id');
    const cachedWeekConfigIds = allClassDayConfigs.map(c => c.id);

    const schoolClassDayConfigs = await ClassDayConfig.query()
      .where('school_timetable_config_id', school_timetable_config.id);

    const sameDayConfigIdsMap: Record<string, number[]> = {};
    for (const c of schoolClassDayConfigs) {
      if (!sameDayConfigIdsMap[c.day]) {
        sameDayConfigIdsMap[c.day] = [];
      }
      sameDayConfigIdsMap[c.day].push(c.id);
    }

    const sameDayConfigIdsAllDays = Array.from(new Set(Object.values(sameDayConfigIdsMap).flat()));
    const cachedAllWeekPeriods = await PeriodsConfig.query()
      .whereIn('class_day_config_id', sameDayConfigIdsAllDays);

    // 3. For each day, generate periods
    let week_timetable: Array<{ class_day_config_id: number, periods: TypeForPeriodsConfig[] }> = [];
    let totalFreePeriods = 0;
    let labDays: number[] = [];
    let ptPeriodsAssigned = 0;

    for (const dayConfig of class_day_configs) {
      let periods: TypeForPeriodsConfig[] = [];
      // let allowedDurations = Array.isArray(dayConfig.allowed_durations)
      //   ? dayConfig.allowed_durations
      //   : JSON.parse(dayConfig.allowed_durations || '[]');
      let numPeriods = max_periods_per_day || school_timetable_config.max_periods_per_day;
      let startTime = dayConfig.day_start_time || '08:00';
      let endTime = dayConfig.day_end_time || '16:00';
      let startMins = this.timeToMinutes(startTime);
      let endMins = this.timeToMinutes(endTime);
      let totalDayMins = endMins - startMins;
      if (totalDayMins <= 0) {
        totalDayMins += 24 * 60;
      }

      let totalBreakDuration = breaks.reduce((sum: number, b: any) => sum + (b.duration || 15), 0);
      let remainingMins = totalDayMins - totalBreakDuration;
      let periodDuration = default_period_duration || school_timetable_config.default_period_duration;
      let remainder = 0;
      if (remainingMins > 0 && numPeriods > 0) {
        let calculatedDuration = Math.floor(remainingMins / numPeriods);
        // Ensure the calculated duration is reasonable (at least 15 minutes)
        if (calculatedDuration >= 15) {
          periodDuration = calculatedDuration;
          remainder = remainingMins % numPeriods;
        }
      }

      let currentTime = startTime;
      // let usedSubjects: Record<number, number> = {};
      let usedPeriods: Record<number, number> = {}; // subjectDivisionId -> count per day
      let consecutiveSubject: { id: number | null, count: number } = { id: null, count: 0 };
      let teacherPeriodsCount: Record<number, number> = {}; // staff_id -> count per day

      // Decide if this day will have a lab block (2 consecutive periods)
      let assignLabToday = false;
      if (
        lab_enabled &&
        lab_configs.length > 0 &&
        labDays.length < 3 &&
        (labDays.length < 2 || Math.random() < 0.5)
      ) {
        assignLabToday = true;
        labDays.push(dayConfig.id);
      }

      let i = 0;
      let period_order = 1;
      while (i < numPeriods) {
        let assigned = false;
        let attempt = 0;

        // BREAK INJECTION CHECK
        let breakAtThisSlot = breaks.find((b: any) => b.period_order === period_order);
        if (breakAtThisSlot) {
          let periodStart = currentTime;
          let breakDuration = breakAtThisSlot.duration || 15;
          let periodEndMinutes = this.timeToMinutes(periodStart) + breakDuration;
          let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
          
          periods.push({
            class_day_config_id: dayConfig.id,
            division_id: division_id,
            period_order: period_order,
            start_time: periodStart,
            end_time: periodEnd,
            is_break: true,
            subjects_division_masters_id: null,
            staff_enrollment_id: null,
            lab_id: null,
            is_pt: false,
            is_free_period: false,
          });
          
          currentTime = periodEnd;
          period_order++;
          continue;
        }

        // PT Period
        if (pt_enabled && include_pt_periods && ptPeriodsAssigned < 2 && Math.random() < 0.15) {
          let periodStart = currentTime;
          let currentPeriodDuration = periodDuration;
          if (remainder > 0) {
            currentPeriodDuration += 1;
            remainder--;
          }
          let periodEndMinutes = this.timeToMinutes(periodStart) + currentPeriodDuration;
          let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
          periods.push({
            class_day_config_id: dayConfig.id,
            division_id: division_id,
            period_order: period_order,
            start_time: periodStart,
            end_time: periodEnd,
            is_break: false,
            subjects_division_masters_id: null,
            staff_enrollment_id: null,
            lab_id: null,
            is_pt: true,
            is_free_period: false,
          });
          currentTime = periodEnd;
          ptPeriodsAssigned++;
          period_order++;
          i++;
          continue;
        }

        // LAB BLOCK: assign 2 consecutive periods if needed
        let labSubjectDivisionIds = subjectDivisionIds;
        if (assignLabToday && i <= numPeriods - 2 && labSubjectDivisionIds.length > 0) {
          let lab = lab_configs[Math.floor(Math.random() * lab_configs.length)];
          let randomSubjectDivisionId = labSubjectDivisionIds[Math.floor(Math.random() * labSubjectDivisionIds.length)];
          let subjectEntry = subjectTeacherMap[randomSubjectDivisionId];
          if (subjectEntry && subjectEntry.teachers && subjectEntry.teachers.length > 0) {
            let teacherList = subjectEntry.teachers;
            let randomTeacherId = teacherList[0];
            let periodStart = currentTime;
            let currentPeriodDuration = periodDuration;
            if (remainder > 0) {
              currentPeriodDuration += 1;
              remainder--;
            }
            let periodEndMinutes = this.timeToMinutes(periodStart) + currentPeriodDuration;
            let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
            let periodConfig: TypeForPeriodsConfig = {
              class_day_config_id: dayConfig.id,
              division_id: division_id,
              period_order: period_order,
              start_time: periodStart,
              end_time: periodEnd,
              is_break: false,
              subjects_division_masters_id: randomSubjectDivisionId,
              staff_enrollment_id: randomTeacherId,
              lab_id: lab.id,
              is_pt: false,
              is_free_period: false,
            };
            let teacherAvailable = await this.checkTeacherAvailability(
              periodConfig,
              dayConfig,
              school_timetable_config,
              sameDayConfigIdsMap[dayConfig.day] || [],
              cachedWeekConfigIds,
              cachedAllWeekPeriods
            );
            let labAvailable = await this.checklabAvailability(
              periodConfig,
              dayConfig,
              school_timetable_config,
              sameDayConfigIdsMap[dayConfig.day] || [],
              lab,
              cachedAllWeekPeriods
            );
            if (
              teacherAvailable.result &&
              labAvailable.result &&
              (usedPeriods[randomSubjectDivisionId] || 0) < 4 &&
              (randomTeacherId === null || (teacherPeriodsCount[randomTeacherId] || 0) < 6)
            ) {
              // Assign two consecutive lab periods
              periods.push(periodConfig);
              // Second period
              let nextPeriodStart = periodEnd;
              let currentPeriodDuration2 = periodDuration;
              if (remainder > 0) {
                currentPeriodDuration2 += 1;
                remainder--;
              }
              let nextPeriodEndMinutes = this.timeToMinutes(nextPeriodStart) + currentPeriodDuration2;
              let nextPeriodEnd = `${String(Math.floor(nextPeriodEndMinutes / 60)).padStart(2, '0')}:${String(nextPeriodEndMinutes % 60).padStart(2, '0')}`;
              let periodConfig2: TypeForPeriodsConfig = {
                ...periodConfig,
                period_order: period_order + 1,
                start_time: nextPeriodStart,
                end_time: nextPeriodEnd,
              };
              periods.push(periodConfig2);
              currentTime = nextPeriodEnd;
              usedPeriods[randomSubjectDivisionId] = (usedPeriods[randomSubjectDivisionId] || 0) + 2;
              if (randomTeacherId !== null) {
                teacherPeriodsCount[randomTeacherId] = (teacherPeriodsCount[randomTeacherId] || 0) + 2;
              }
              consecutiveSubject = {
                id: randomSubjectDivisionId,
                count: 2,
              };
              period_order += 2;
              i += 2;
              continue;
            }
          }
          // If lab assignment fails, fallback to normal assignment below
        }

        // NORMAL PERIOD ASSIGNMENT
        while (!assigned && attempt < 3 && subjectDivisionIds.length > 0) {
          let randomSubjectDivisionId = subjectDivisionIds[Math.floor(Math.random() * subjectDivisionIds.length)];
          let subjectEntry = subjectTeacherMap[randomSubjectDivisionId];
          
          if (subjectEntry && subjectEntry.teachers && subjectEntry.teachers.length > 0) {
            let teacherList = subjectEntry.teachers;
            let randomTeacherId = teacherList[0];
            let periodStart = currentTime;
            let currentPeriodDuration = periodDuration;
            if (remainder > 0) {
              currentPeriodDuration += 1;
              remainder--;
            }
            let periodEndMinutes = this.timeToMinutes(periodStart) + currentPeriodDuration;
            let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
            let periodConfig: TypeForPeriodsConfig = {
              class_day_config_id: dayConfig.id,
              division_id: division_id,
              period_order: period_order,
              start_time: periodStart,
              end_time: periodEnd,
              is_break: false,
              subjects_division_masters_id: randomSubjectDivisionId,
              staff_enrollment_id: randomTeacherId,
              lab_id: null,
              is_pt: false,
              is_free_period: false,
            };
            let teacherAvailable = await this.checkTeacherAvailability(
              periodConfig,
              dayConfig,
              school_timetable_config,
              sameDayConfigIdsMap[dayConfig.day] || [],
              cachedWeekConfigIds,
              cachedAllWeekPeriods
            );
            // When assigning a subject, add this check:
            if (
              subjectPrefMap[subjectEntry.subject.id]?.periods_per_week !== undefined &&
              subjectWeekCount[randomSubjectDivisionId] >= subjectPrefMap[subjectEntry.subject.id].periods_per_week
            ) {
              attempt++;
              continue;
            }
            if (teacherAvailable.result) {
              assigned = true;
              periods.push(periodConfig);
              currentTime = periodEnd;
              usedPeriods[randomSubjectDivisionId] = (usedPeriods[randomSubjectDivisionId] || 0) + 1;
              if (randomTeacherId !== null) {
                teacherPeriodsCount[randomTeacherId] = (teacherPeriodsCount[randomTeacherId] || 0) + 1;
              }
              subjectWeekCount[randomSubjectDivisionId] = (subjectWeekCount[randomSubjectDivisionId] || 0) + 1;
              if (consecutiveSubject.id === randomSubjectDivisionId) {
                consecutiveSubject.count += 1;
              } else {
                consecutiveSubject = { id: randomSubjectDivisionId, count: 1 };
              }
              period_order++;
              i++;
            } else {
              attempt++;
            }
          } else {
            attempt++;
          }
        }
        if (!assigned) {
          // Only up to free_periods_count free periods allowed for the week
          if (totalFreePeriods < free_periods_count) {
            let periodStart = currentTime;
            let currentPeriodDuration = periodDuration;
            if (remainder > 0) {
              currentPeriodDuration += 1;
              remainder--;
            }
            let periodEndMinutes = this.timeToMinutes(periodStart) + currentPeriodDuration;
            let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
            periods.push({
              class_day_config_id: dayConfig.id,
              division_id: division_id,
              period_order: period_order,
              start_time: periodStart,
              end_time: periodEnd,
              is_break: false,
              subjects_division_masters_id: null,
              staff_enrollment_id: null,
              lab_id: null,
              is_pt: false,
              is_free_period: true,
            });
            currentTime = periodEnd;
            totalFreePeriods++;
            consecutiveSubject = { id: null, count: 0 };
            period_order++;
            i++;
          } else {
            // If free period limit reached, assign a random valid subject/teacher ignoring constraints
            let randomSubjectDivisionId = subjectDivisionIds[Math.floor(Math.random() * subjectDivisionIds.length)];
            let subjectEntry = subjectTeacherMap[randomSubjectDivisionId];
            let teacherList = subjectEntry.teachers;
            let randomTeacherId = teacherList[0];
            let periodStart = currentTime;
            let currentPeriodDuration = periodDuration;
            if (remainder > 0) {
              currentPeriodDuration += 1;
              remainder--;
            }
            let periodEndMinutes = this.timeToMinutes(periodStart) + currentPeriodDuration;
            let periodEnd = `${String(Math.floor(periodEndMinutes / 60)).padStart(2, '0')}:${String(periodEndMinutes % 60).padStart(2, '0')}`;
            periods.push({
              class_day_config_id: dayConfig.id,
              division_id: division_id,
              period_order: period_order,
              start_time: periodStart,
              end_time: periodEnd,
              is_break: false,
              subjects_division_masters_id: randomSubjectDivisionId,
              staff_enrollment_id: randomTeacherId,
              lab_id: null,
              is_pt: false,
              is_free_period: false,
            });
            currentTime = periodEnd;
            consecutiveSubject = { id: randomSubjectDivisionId, count: 1 };
            period_order++;
            i++;
          }
        }
      }
      week_timetable.push({ class_day_config_id: dayConfig.id, periods });
    }
    return ctx.response.status(200).json({
      message: 'Weekly timetable generated successfully',
      timetable: week_timetable
    });
  }

  async exportTimeTablePDF(ctx: HttpContext) {
    const { response } = ctx
    const { division_id } = ctx.params
    let academic_session_id = ctx.request.input('academic_session') || ctx.request.input('academic_session_id')

    if (!ctx.auth.user?.school_id) {
      return ctx.response.badRequest({ message: 'School reference missing' })
    }

    const schoolId = ctx.auth.user.school_id

    // If academic_session_id is not provided, return error
    if (!academic_session_id) {
      return ctx.response.badRequest({ message: 'academic_session is required' })
    }

    // Load division
    const division = await db.from('divisions').where('id', division_id).first()
    if (!division) {
      return ctx.response.notFound({ message: 'Division not found' })
    }

    // Load class
    const classRow = await db.from('classes').where('id', division.class_id).first()
    if (!classRow) {
      return ctx.response.notFound({ message: 'Class not found' })
    }


    // Load School Details
    const school = await db.from('schools').where('id', schoolId).first()

    // Load logo image similar to lesson plan export
    let logoImage: string | null = null
    try {
      const logoPath = path.resolve(process.cwd(), 'resources/logo.jpg')
      if (fs.existsSync(logoPath)) {
        const logoData = fs.readFileSync(logoPath)
        logoImage = `data:image/jpeg;base64,${logoData.toString('base64')}`
      }
    } catch (err) {
      console.error('Error loading logo:', err)
    }

    // Load timetable config with class day and period configs preloaded
    const school_timetable_config = await SchoolTimeTableConfig
      .query()
      .where('academic_year', Number(academic_session_id))
      .preload('lab_config')
      .preload('class_day_config', (class_query) => {
        class_query.preload('period_config', (query) => {
          query.where('division_id', division_id)
            .preload('period_config_subject', (sq) => sq.preload('subject'))
            .preload('period_config_class_day', (cq) => cq.preload('class'))
            .preload('staff_enrollment', (seq) => seq.preload('staff'))
        })
        class_query.where('class_id', division.class_id)
      })
      .first()

    if (!school_timetable_config) {
      return ctx.response.notFound({ message: 'No timetable configuration found for this class and division.' })
    }

    // The term printed on the sheet: the one asked for, else the one running today. A requested term prints its
    // own saved timetable instead of the live one.
    const requestedTermId = Number(ctx.request.input('term_id')) || null
    const classTerms = await listTerms(division.class_id, Number(academic_session_id))
    const today = todayKey()
    const printedTerm =
      (requestedTermId ? classTerms.find((t) => Number(t.id) === requestedTermId) : null) ||
      classTerms.find((t) => dateOnly(t.start_date)! <= today && today <= dateOnly(t.end_date)!) ||
      null
    if (requestedTermId && printedTerm) {
      const termVersion = await TimetableVersion.query()
        .where('division_id', Number(division_id))
        .andWhere('academic_year', Number(academic_session_id))
        .andWhere('term_id', printedTerm.id)
        .first()
      if (termVersion) {
        const snapshot = parseVersionPeriods(termVersion)
        const dayIdByName = new Map<string, number>(
          (school_timetable_config.class_day_config || []).map((d) => [d.day, Number(d.id)])
        )
        for (const day of school_timetable_config.class_day_config || []) {
          ;(day as any).period_config = snapshot.filter(
            (p) => Number(p.class_day_config_id ?? dayIdByName.get(p.day)) === Number(day.id)
          )
        }
      }
    }
    const showDate = (value: unknown) => {
      const d = dateOnly(value)
      return d ? DateTime.fromISO(d).toFormat('dd LLL yyyy') : ''
    }

    // Activity type of each non-lecture subject (e.g. "Seminar"), printed under the subject name
    const nonLectureTemplates = await getNonLectureTemplatesForClass(
      division.class_id,
      Number(academic_session_id),
      ctx.auth.user?.school_id
    )
    const activityTypes = activityTypesBySubject(nonLectureTemplates)
    const nonLectureSubjects = new Set(nonLectureTemplates.map((t) => Number(t.subjectId)).filter(Boolean))

    const hasPeriodConfig = school_timetable_config.class_day_config?.some(
      (dayConfig) => dayConfig.period_config && dayConfig.period_config.length > 0
    )
    if (!hasPeriodConfig) {
      return ctx.response.notFound({ message: 'No timetable configuration found for this class and division.' })
    }

    // Sort days chronologically and filter out invalid/empty day configs
    const dayOrder = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat']
    const dayConfigs = (school_timetable_config.class_day_config || [])
      .filter((dayConfig) => dayConfig.day && dayOrder.includes(dayConfig.day.toLowerCase()) && dayConfig.period_config && dayConfig.period_config.length > 0)
      .sort((a, b) => dayOrder.indexOf(a.day.toLowerCase()) - dayOrder.indexOf(b.day.toLowerCase()))

    const dayMap: Record<string, string> = {
      mon: 'Monday',
      tue: 'Tuesday',
      wed: 'Wednesday',
      thu: 'Thursday',
      fri: 'Friday',
      sat: 'Saturday',
      sun: 'Sunday'
    }

    // Calculate max periods in a day based on highest period_order (not array length)
    let maxPeriods = 0
    dayConfigs.forEach((dayConfig) => {
      if (dayConfig.period_config) {
        dayConfig.period_config.forEach((period) => {
          if (period.period_order) {
            maxPeriods = Math.max(maxPeriods, period.period_order)
          }
        })
      }
    })

    if (maxPeriods === 0) {
      maxPeriods = 8
    }

    // "subject_ids" (division subject ids) prints only those subjects. The days and period columns stay as in
    // the full timetable, so every class keeps its place in the week.
    const subjectIds = new Set<number>(
      String(ctx.request.input('subject_ids') || '')
        .split(',')
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
    // "type" prints only the lectures or only the non-lectures. A class is a non-lecture when it is for a batch
    // or in a lab (as the week view labels it), or its subject has a non-lecture plan.
    const requestedType = String(ctx.request.input('type') || '')
    const classType = requestedType === 'lecture' || requestedType === 'non_lecture' ? requestedType : null
    const isNonLecture = (period: any) =>
      !!period.batch_name ||
      !!period.lab_id ||
      nonLectureSubjects.has(Number(period.period_config_subject?.subject?.id))
    const ofType = (period: any) => {
      if (!classType) return true
      if (period.is_break) return false
      if (classType === 'non_lecture') return isNonLecture(period)
      return !!period.subjects_division_masters_id && !isNonLecture(period)
    }
    const isFiltered = subjectIds.size > 0 || classType !== null
    const isPrinted = (period: any) =>
      ofType(period) &&
      (subjectIds.size === 0 || (!period.is_break && subjectIds.has(Number(period.subjects_division_masters_id))))
    const printedSubjectNames = new Set<string>()
    if (isFiltered) {
      const printed = dayConfigs.flatMap((d) => d.period_config.filter(isPrinted))
      if (printed.length === 0) {
        return ctx.response.notFound({ message: 'There are no such classes in this timetable.' })
      }
      // the names are listed when particular subjects were chosen
      if (subjectIds.size > 0) {
        for (const p of printed) printedSubjectNames.add(p.period_config_subject?.subject?.name || 'Unknown')
      }
    }
    const typeLabel = classType === 'lecture' ? 'Lectures' : classType === 'non_lecture' ? 'Non-Lectures' : ''

    // Construct headers
    const gridHeader = [
      { text: 'Day', style: 'tableHeader', alignment: 'center' }
    ]
    for (let i = 1; i <= maxPeriods; i++) {
      gridHeader.push({ text: `Period ${i}`, style: 'tableHeader', alignment: 'center' })
    }

    const gridBody: any[] = [gridHeader]
    dayConfigs.forEach((dayConfig) => {
      const dayKey = dayConfig.day.toLowerCase()
      const dayLabel = dayMap[dayKey] || dayConfig.day.toUpperCase()
      const row: any[] = [
        { text: dayLabel, style: 'dayHeader', alignment: 'center', bold: true }
      ]

      const periods = dayConfig.period_config.filter(isPrinted).sort((a, b) => a.period_order - b.period_order)

      for (let i = 1; i <= maxPeriods; i++) {
        const matchingPeriods = periods.filter(p => p.period_order === i)
        if (matchingPeriods.length === 0) {
          row.push({ text: '-', alignment: 'center', fontSize: 8, margin: [0, 4, 0, 4] })
          continue
        }

        const cellContent: any[] = []
        let fillColor = '#ffffff'

        matchingPeriods.forEach((period, idx) => {
          if (idx > 0) {
            cellContent.push({ text: '----------------', fontSize: 6, color: '#94a3b8', alignment: 'center', margin: [0, 1, 0, 1] })
          }

          const timeStr = `${period.start_time || ''} - ${period.end_time || ''}`.trim()
          if (timeStr && timeStr !== '-') {
            cellContent.push({ text: timeStr, fontSize: 6.5, color: '#475569', alignment: 'center', margin: [0, 0, 0, 2] })
          }

          if (period.is_break) {
            fillColor = '#ffffff'
            cellContent.push({ text: 'BREAK', style: 'breakText', alignment: 'center', bold: true })
          } else if (period.is_library) {
            fillColor = '#ffffff'
            cellContent.push({ text: 'LIBRARY', style: 'libraryText', alignment: 'center', bold: true })
          } else if (period.is_seminar) {
            fillColor = '#ffffff'
            cellContent.push({ text: 'SEMINAR', style: 'seminarText', alignment: 'center', bold: true })
          } else if (period.is_pt) {
            fillColor = '#ffffff'
            cellContent.push({ text: 'PT', style: 'ptText', alignment: 'center', bold: true })
          } else if (period.is_free_period) {
            fillColor = '#ffffff'
            cellContent.push({ text: 'FREE', style: 'freeText', alignment: 'center', bold: true })
          } else {
            if (period.batch_name) {
              cellContent.push({ text: `[${period.batch_name}]`, fontSize: 7, color: '#1e40af', alignment: 'center', bold: true })
            }

            const subject = period.period_config_subject?.subject
            const subjectName = subject ? subject.name : 'Unknown'
            const subjectCode = period.period_config_subject?.code_for_division || subject?.code || ''
            const activity = subject ? (activityTypes.get(Number(subject.id)) || []).join(', ') : ''
            const subjectDisplay = [subjectName, subjectCode ? `(${subjectCode})` : '', activity ? `[${activity}]` : '']
              .filter(Boolean)
              .join('\n')

            cellContent.push({ text: subjectDisplay, style: 'subjectText', alignment: 'center', bold: true })

            const staff = period.staff_enrollment?.staff
            if (staff) {
              const teacherName = `${staff.first_name || ''} ${staff.last_name ? staff.last_name.charAt(0).toUpperCase() + '.' : ''}`.trim()
              cellContent.push({ text: teacherName, style: 'teacherText', alignment: 'center', margin: [0, 1, 0, 0] })
            }

            if (period.lab_id) {
              const lab = school_timetable_config.lab_config?.find(l => l.id === period.lab_id)
              if (lab) {
                cellContent.push({ text: `Lab: ${lab.name}`, style: 'labText', alignment: 'center', margin: [0, 1, 0, 0] })
              }
              fillColor = '#ffffff'
            } else {
              fillColor = '#ffffff'
            }
          }
        })

        row.push({
          stack: cellContent,
          fillColor,
          margin: [1, 3, 1, 3]
        })
      }
      gridBody.push(row)
    })

    const schoolName = school?.name || 'C. N. Kothari Homoeopathic Medical College & Research Centre - VYARA'

    // Separate by ampersand if default logo text to match the LP styling
    let schoolTitleContent: any[] = []
    if (schoolName.includes('&')) {
      const parts = schoolName.split('&')
      schoolTitleContent.push({ text: parts[0].trim(), style: 'collegeTitle', alignment: 'center' })
      schoolTitleContent.push({ text: '&', style: 'collegeAmpersand', alignment: 'center' })
      schoolTitleContent.push({ text: parts[1].trim(), style: 'collegeTitle', alignment: 'center' })
    } else if (schoolName === 'C. N. Kothari Homoeopathic Medical College & Research Centre - VYARA') {
      schoolTitleContent.push({ text: 'C. N. Kothari Homoeopathic Medical College', style: 'collegeTitle', alignment: 'center' })
      schoolTitleContent.push({ text: '&', style: 'collegeAmpersand', alignment: 'center' })
      schoolTitleContent.push({ text: 'Research Centre - VYARA', style: 'collegeTitle', alignment: 'center' })
    } else {
      schoolTitleContent.push({ text: schoolName, style: 'collegeTitle', alignment: 'center' })
    }

    const docDefinition: any = {
      pageOrientation: 'landscape',
      pageMargins: [20, 20, 20, 20],
      content: [
        // 1. Header: logo + college name
        {
          columns: [
            {
              width: 60,
              stack: [logoImage ? { image: logoImage, width: 50, height: 50, alignment: 'center' } : {
                canvas: [
                  { type: 'circle', x: 25, y: 25, r: 22, lineWidth: 1.5, lineColor: '#1e293b' },
                  { type: 'circle', x: 25, y: 25, r: 18, lineWidth: 0.8, lineColor: '#1e293b' }
                ],
                width: 50,
                height: 50
              }]
            },
            {
              width: '*',
              stack: schoolTitleContent,
              margin: [-20, 5, 0, 0]
            }
          ],
          margin: [0, 0, 0, 4]
        },
        // Divider
        {
          canvas: [
            { type: 'rect', x: 0, y: 0, w: 801, h: 1.5, color: '#1e293b' },
            { type: 'rect', x: 0, y: 3, w: 801, h: 0.5, color: '#1e293b' }
          ],
          margin: [0, 2, 0, 6]
        },
        // 2. Class details section
        {
          table: {
            widths: ['100%'],
            body: [[{
              stack: [
                { text: 'WEEKLY CLASS TIMETABLE', style: 'detailsSubject', alignment: 'center' },
                {
                  text: [
                    { text: 'Class: ', bold: true },
                    { text: `Class ${classRow?.class || ''}` },
                    { text: '   |   ', color: '#cbd5e1' },
                    ...(printedTerm
                      ? [
                          { text: 'Term: ', bold: true },
                          { text: `${printedTerm.name} (${showDate(printedTerm.start_date)} to ${showDate(printedTerm.end_date)})` },
                          { text: '   |   ', color: '#cbd5e1' },
                        ]
                      : []),
                    { text: 'Academic Year: ', bold: true },
                    { text: `${academic_session_id || ''}` }
                  ],
                  alignment: 'center', margin: [0, 1, 0, 1], fontSize: 8.5
                },
                ...(typeLabel
                  ? [
                      {
                        text: [{ text: 'Showing: ', bold: true }, { text: `${typeLabel} only` }],
                        alignment: 'center', margin: [0, 1, 0, 1], fontSize: 8.5
                      },
                    ]
                  : []),
                ...(printedSubjectNames.size > 0
                  ? [
                      {
                        text: [
                          { text: printedSubjectNames.size > 1 ? 'Subjects: ' : 'Subject: ', bold: true },
                          { text: [...printedSubjectNames].join(', ') },
                        ],
                        alignment: 'center', margin: [0, 1, 0, 1], fontSize: 8.5
                      },
                    ]
                  : []),
              ],
              margin: [6, 2, 6, 2]
            }]]
          },
          layout: {
            hLineWidth: () => 1, vLineWidth: () => 1,
            hLineColor: () => '#94a3b8', vLineColor: () => '#94a3b8'
          },
          margin: [0, 0, 0, 6]
        },
        // 3. Grid table
        {
          table: {
            headerRows: 1,
            widths: ['9%', ...Array(maxPeriods).fill('*')],
            body: gridBody
          },
          layout: {
            hLineWidth: (i: number, node: any) => (i === 0 || i === node.table.body.length) ? 1 : 0.5,
            vLineWidth: (i: number, node: any) => (i === 0 || i === node.table.widths.length) ? 1 : 0.5,
            hLineColor: () => '#475569',
            vLineColor: () => '#475569',
            paddingLeft: () => 2,
            paddingRight: () => 2,
            paddingTop: () => 2,
            paddingBottom: () => 2
          },
          margin: [0, 0, 0, 6]
        }
      ],
      styles: {
        collegeTitle:    { fontSize: 12, bold: true, color: '#1e293b' },
        collegeAmpersand:{ fontSize: 10, bold: true, color: '#1e293b' },
        detailsSubject:  { fontSize: 10, bold: true, color: '#1e293b' },
        tableHeader:     { bold: true, fontSize: 8, color: '#0f172a', fillColor: '#ffffff' },
        dayHeader:       { fontSize: 8, color: '#1e293b' },
        breakText:       { fontSize: 7.5, color: '#b45309' },
        ptText:          { fontSize: 7.5, color: '#6b21a8' },
        freeText:        { fontSize: 7.5, color: '#475569' },
        subjectText:     { fontSize: 7.5, color: '#0f172a' },
        teacherText:     { fontSize: 6.5, color: '#334155' },
        labText:         { fontSize: 6.5, color: '#1e3a8a' }
      },
      defaultStyle: { font: 'Roboto', fontSize: 7.5 }
    }

    const printer = new PdfPrinter(fonts, fs as any, { resolve: () => { }, resolved: () => Promise.resolve() })
    const pdfDoc = await (printer as any).createPdfKitDocument(docDefinition)
    const chunks: Buffer[] = []
    pdfDoc.on('data', (chunk: Buffer) => chunks.push(chunk))
    const pdfBufferPromise = new Promise<Buffer>((resolve, reject) => {
      pdfDoc.on('end', () => resolve(Buffer.concat(chunks)))
      pdfDoc.on('error', reject)
    })
    pdfDoc.end()
    const pdfBuffer = await pdfBufferPromise

    const filename = `Timetable-Class_${classRow?.class || ''}-${division?.division || ''}${typeLabel ? `-${typeLabel}` : ''}${subjectIds.size ? '-Subjects' : ''}.pdf`

    // Upload to DigitalOcean Spaces
    try {
      const uploadResult = await SpacesService.uploadExport('timetable', filename, pdfBuffer)
      response.header('x-cloud-url', uploadResult.url)
      response.header('Access-Control-Expose-Headers', 'x-cloud-url')
    } catch (e) {
      console.error('[TimeTableController] Failed to upload export to Spaces:', e)
    }

    response.header('Content-Type', 'application/pdf')
    response.header('Content-Disposition', `attachment; filename="${filename}"`)
    return response.send(pdfBuffer)
  }
}


