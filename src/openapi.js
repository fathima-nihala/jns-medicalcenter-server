// OpenAPI 3 spec for Swagger UI (served at /api-docs).
const ref = n => ({ $ref: `#/components/schemas/${n}` });
const body = (schema, example) => ({ required: true, content: { 'application/json': { schema, example } } });
const ok = (description = 'OK', schema) => ({ description, ...(schema && { content: { 'application/json': { schema } } }) });
const secured = [{ bearerAuth: [] }];
const id = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } };
const qp = (name, description, type = 'string') => ({ name, in: 'query', description, schema: { type } });
const okRes = { 200: ok('{ "ok": true }', ref('Ok')), 401: ok('Unauthorized') };

export default (serverUrl) => ({
  openapi: '3.0.3',
  info: { title: 'JNS Medical Centre API', version: '1.0.0', description: 'Public website API (/api) and admin API (/admin-api). For admin routes: call POST /admin-api/login, copy the token, click **Authorize** and paste it.' },
  servers: [{ url: serverUrl }],
  tags: [{ name: 'Website' }, { name: 'Admin Auth' }, { name: 'Dashboard' }, { name: 'Enquiries' }, { name: 'Reviews' }, { name: 'Patients' }, { name: 'Notifications' }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Ok: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'integer' } } },
      EnquiryInput: { type: 'object', required: ['name', 'phone', 'message'], properties: {
        type: { type: 'string', enum: ['contact', 'home_care', 'appointment'] }, name: { type: 'string' }, phone: { type: 'string' },
        email: { type: 'string', description: 'Required unless type = home_care' }, message: { type: 'string' },
        department: { type: 'string' }, enquiryType: { type: 'string' }, subject: { type: 'string' } } },
      AdminRecordInput: { type: 'object', required: ['name'], properties: {
        name: { type: 'string' }, type: { type: 'string', enum: ['contact', 'appointment', 'home_care', 'other'], default: 'other' },
        phone: { type: 'string' }, email: { type: 'string' }, message: { type: 'string' } },
        description: 'At least one of phone / email is required.' },
      PatientInput: { type: 'object', required: ['name', 'phone'], properties: {
        name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, address: { type: 'string' }, notes: { type: 'string' },
        dob: { type: 'string', format: 'date', description: 'Required on create' }, gender: { type: 'string', enum: ['Male', 'Female', 'Other'], description: 'Required on create' },
        bloodGroup: { type: 'string', enum: ['O+', 'A+', 'B+', 'AB+', 'O-', 'A-', 'B-', 'AB-'] },
        recordType: { type: 'string', enum: ['appointment', 'contact', 'home_care', 'other'], description: 'Required on create; also creates a linked enquiry of this type' },
        department: { type: 'string', description: 'Required on create' }, doctor: { type: 'string', description: 'Required on create' },
        preferredAt: { type: 'string', example: '2026-12-26T11:30', description: 'Required on create (IST)' }, chiefComplaint: { type: 'string', description: 'Required on create' },
        bloodPressure: { type: 'string' }, pulse: { type: 'string' }, temperature: { type: 'string' }, weight: { type: 'string' },
        allergies: { type: 'string' }, medicalHistory: { type: 'string' },
        emergencyName: { type: 'string', description: 'Required on create' }, emergencyPhone: { type: 'string', description: 'Required on create' },
        relationship: { type: 'string', enum: ['Parent / Guardian', 'Spouse', 'Sibling', 'Other'] },
        paymentType: { type: 'string', enum: ['Self-pay', 'Private insurance', 'Government scheme'] }, sendConfirmation: { type: 'boolean' } } },
    },
  },
  paths: {
    '/api/reviews': {
      get: { tags: ['Website'], summary: 'List reviews (count, average)', parameters: [qp('q', 'Search name or text')], responses: { 200: ok('Reviews') } },
      post: { tags: ['Website'], summary: 'Submit a review (text must be 30+ words)',
        requestBody: body({ type: 'object', required: ['name', 'rating', 'text'], properties: { name: { type: 'string' }, rating: { type: 'integer', minimum: 1, maximum: 5 }, text: { type: 'string' } } },
          { name: 'Anu', rating: 5, text: 'The doctors and staff were very caring and attentive throughout my visit, explained everything clearly, and the facility was clean and well organised so I would happily recommend it.' }),
        responses: { 201: ok('Created'), 400: ok('Validation error') } },
    },
    '/api/enquiries': { post: { tags: ['Website'], summary: 'Submit contact / home care / appointment form',
      requestBody: body(ref('EnquiryInput'), { type: 'contact', name: 'John', phone: '9876543210', email: 'john@example.com', message: 'Need information' }),
      responses: { 201: ok('Created', ref('Ok')), 400: ok('Validation error') } } },

    '/admin-api/login': { post: { tags: ['Admin Auth'], summary: 'Admin login → JWT token',
      requestBody: body({ type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } }, { email: 'admin@example.com', password: '' }),
      responses: { 200: ok('{ token, email }'), 401: ok('Invalid email or password') } } },
    '/admin-api/logout': { post: { tags: ['Admin Auth'], summary: 'Logout (revokes current token)', security: secured, responses: okRes } },
    '/admin-api/me': { get: { tags: ['Admin Auth'], summary: 'Validate session (200 = valid, 401 = expired / logged out)', security: secured, responses: { 200: ok('{ authenticated, email, expiresAt }'), 401: ok('Unauthorized') } } },
    '/admin-api/change-password': { post: { tags: ['Admin Auth'], summary: 'Change admin password', security: secured,
      requestBody: body({ type: 'object', properties: { currentPassword: { type: 'string' }, newPassword: { type: 'string', minLength: 8 } } }), responses: { ...okRes, 400: ok('Invalid') } } },

    '/admin-api/dashboard': { get: { tags: ['Dashboard'], summary: 'Cards + trend + breakdown + recent activity', security: secured,
      parameters: [qp('days', 'Trend length 1-90 (default 7)', 'integer')], responses: { 200: ok('{ stats, trend, breakdown, breakdownTotal, recent }'), 401: ok('Unauthorized') } } },
    '/admin-api/stats': { get: { tags: ['Dashboard'], summary: 'Card counts only', security: secured, responses: { 200: ok('Stats') } } },
    '/admin-api/search': { get: { tags: ['Dashboard'], summary: 'Global search', security: secured, parameters: [qp('q', 'Search text')], responses: { 200: ok('{ reviews, enquiries, patients }') } } },

    '/admin-api/enquiries': {
      get: { tags: ['Enquiries'], summary: 'List enquiries', security: secured,
        parameters: [qp('category', ''), qp('type', ''), qp('status', 'new | read | resolved'), qp('department', ''), qp('from', 'YYYY-MM-DD'), qp('to', 'YYYY-MM-DD'), qp('search', '')], responses: { 200: ok('Enquiries') } },
      post: { tags: ['Enquiries'], summary: 'New record (admin adds an enquiry)', security: secured,
        requestBody: body(ref('AdminRecordInput'), { name: 'Jane', type: 'other', phone: '9876543210', email: 'jane@example.com', message: 'Walk-in enquiry' }),
        responses: { 201: ok('Created', ref('Ok')), 400: ok('Validation error') } },
    },
    '/admin-api/enquiries/categories': { get: { tags: ['Enquiries'], summary: 'Counts per category', security: secured, responses: { 200: ok('Categories') } } },
    '/admin-api/enquiries/departments': { get: { tags: ['Enquiries'], summary: 'Distinct departments', security: secured, responses: { 200: ok('Departments') } } },
    '/admin-api/enquiries/mark-read': { post: { tags: ['Enquiries'], summary: 'Mark new enquiries as read', security: secured,
      requestBody: body({ type: 'object', properties: { category: { type: 'string' } } }, { category: '' }), responses: okRes } },
    '/admin-api/enquiries/{id}': {
      patch: { tags: ['Enquiries'], summary: 'Change status', security: secured, parameters: [id],
        requestBody: body({ type: 'object', properties: { status: { type: 'string', enum: ['new', 'read', 'resolved'] } } }, { status: 'read' }), responses: okRes },
      delete: { tags: ['Enquiries'], summary: 'Delete enquiry', security: secured, parameters: [id], responses: okRes },
    },

    '/admin-api/reviews': { get: { tags: ['Reviews'], summary: 'List reviews', security: secured, parameters: [qp('rating', '1-5', 'integer'), qp('q', '')], responses: { 200: ok('Reviews') } } },
    '/admin-api/reviews/{id}': { delete: { tags: ['Reviews'], summary: 'Delete review', security: secured, parameters: [id], responses: okRes } },

    '/admin-api/patients': {
      get: { tags: ['Patients'], summary: 'List patients', security: secured, parameters: [qp('q', '')], responses: { 200: ok('Patients') } },
      post: { tags: ['Patients'], summary: 'Create patient', security: secured, requestBody: body(ref('PatientInput')), responses: { 201: ok('Created', ref('Ok')), 409: ok('Phone exists') } },
    },
    '/admin-api/patients/{id}': {
      get: { tags: ['Patients'], summary: 'Patient with enquiries', security: secured, parameters: [id], responses: { 200: ok('Patient'), 404: ok('Not found') } },
      put: { tags: ['Patients'], summary: 'Update patient', security: secured, parameters: [id], requestBody: body(ref('PatientInput')), responses: okRes },
      delete: { tags: ['Patients'], summary: 'Delete patient', security: secured, parameters: [id], responses: okRes },
    },

    '/admin-api/notifications': {
      get: { tags: ['Notifications'], summary: 'Latest 100', security: secured, responses: { 200: ok('Notifications') } },
      delete: { tags: ['Notifications'], summary: 'Clear all', security: secured, responses: okRes },
    },
    '/admin-api/notifications/read-all': { post: { tags: ['Notifications'], summary: 'Mark all read', security: secured, responses: okRes } },
    '/admin-api/notifications/{id}/read': { post: { tags: ['Notifications'], summary: 'Mark one read', security: secured, parameters: [id], responses: okRes } },
  },
});
